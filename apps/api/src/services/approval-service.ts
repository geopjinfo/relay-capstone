import type {
  ApprovalRepository,
  ApprovalStatus,
  Decider,
  Decision,
  JobRepository,
  ListedApproval,
  RunRepository,
  RunStatus,
  StepRepository,
  UnitOfWork,
} from '@relay/db';
import { higherRole, type Actor } from '../lib/permissions.js';
import type { Logger } from '../observability/logger.js';
import { fail, ok, type Result } from './result.js';
import type { ApiMetrics } from '../observability/metrics.js';

/** With one demo token there is one decider; the field still exists (AC §4, SAD 7). */
export const DEMO_DECIDER = 'demo-approver';

export type { Decision } from '@relay/db';

/** What controllers see of an approval; they never import the db package. */
export type ApprovalView = ListedApproval;

export interface DecidedApproval {
  readonly approval: ApprovalView;
  /** Where the run stands after this decision: `waiting_approval` until a worker claims it. */
  readonly runStatus: RunStatus;
}

export interface ApprovalService {
  list(status: ApprovalStatus | undefined): Promise<Result<readonly ApprovalView[]>>;
  decide(
    id: string,
    decision: Decision,
    request: DecisionInput,
    log: Logger,
  ): Promise<Result<DecidedApproval>>;
}

/** Who is deciding and what they add (REQ-214). */
export interface DecisionInput {
  /** The platform hook's caller; absent means the v1 demo decider. */
  readonly actor?: Actor;
  readonly comment?: string;
}

/**
 * The decider to record. The demo token is the v1 `demo-approver` with nothing else, so its rows
 * read as v1 did. A key is named by its id. A person is named by their user id, with the role
 * they hold on this workflow: their workspace role, raised by a grant there.
 */
export function deciderFor(input: DecisionInput, workflowId: string): Decider {
  const { actor } = input;
  const comment = input.comment === undefined ? {} : { comment: input.comment };
  if (actor === undefined || actor.kind === 'demo_token') {
    return { by: DEMO_DECIDER, via: 'demo_token', ...comment };
  }
  if (actor.kind === 'api_key') return { by: actor.keyId, via: 'api_key', ...comment };
  return {
    by: actor.userId,
    via: 'session',
    userId: actor.userId,
    role: higherRole(actor.role, actor.grants.get(workflowId)),
    ...comment,
  };
}

/** Only what the decision touches, so a unit test can fake it (the full set satisfies it). */
export interface ApprovalRepositories {
  readonly approvals: Pick<ApprovalRepository, 'list' | 'findRunId' | 'decidePending'>;
  readonly jobs: Pick<JobRepository, 'lockForUpdate' | 'markReady' | 'endUnleased'>;
  readonly steps: Pick<StepRepository, 'cancelUnleasedWaits'>;
  readonly runs: Pick<RunRepository, 'load' | 'cancelUnleased'>;
}

/**
 * The pause writes the pending row and parks the job in one checkpoint, and cancel closes the
 * row in the same transaction that ends the job, so a pending approval always has a parked job.
 * Anything else is a broken invariant: throw, so the transaction rolls back and it's logged.
 */
class ApprovalInvariantError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ApprovalInvariantError';
  }
}

export function createApprovalService(deps: {
  readonly uow: UnitOfWork<ApprovalRepositories>;
  /** Counts a run a reject ended, after the commit (D-121). */
  readonly metrics?: Pick<ApiMetrics, 'runCancelled'>;
  /** RELAY_NO_SELF_APPROVAL (REQ-214): the person who started a run can't decide its gates. */
  readonly noSelfApproval?: boolean;
}): ApprovalService {
  const { uow } = deps;
  return {
    list: (status) => uow.transaction(async (repos) => ok(await repos.approvals.list(status))),

    decide: async (id, decision, request, log) => {
      const result = await uow.transaction(async (repos) => {
        // A plain read first, so the job row can be locked before approvals (D-067, SAD 9d).
        const runId = await repos.approvals.findRunId(id);
        if (runId === null) return fail('not_found', `Approval ${id} not found`);
        const job = await repos.jobs.lockForUpdate(runId);
        // A plain read, so the lock order stays jobs, approvals, runs (D-067).
        const before = await repos.runs.load(runId);
        if (before === null) throw new ApprovalInvariantError(`run ${runId} vanished`);
        const decider = deciderFor(request, before.workflowId);
        const decided = await repos.approvals.decidePending(id, decision, decider);
        if (decided.kind === 'not_pending') {
          return decided.exists
            ? fail('approval_already_decided', `Approval ${id} is no longer pending`)
            : fail('not_found', `Approval ${id} not found`);
        }
        // After the pending check, so a decided gate still answers 409; failing rolls back. It
        // returns before the job invariant below, which the rollback leaves untouched anyway.
        if (
          deps.noSelfApproval === true &&
          decider.userId !== undefined &&
          before.triggeredByUserId === decider.userId
        ) {
          return fail(
            'forbidden',
            'You started this run, so someone else must decide its approval',
          );
        }
        // Checked after the decide, so a second click on an approved (ready) job is still a 409.
        // Reject must not end a ready job: one with an open dispatching row needs its re-send.
        if (job?.state !== 'parked') {
          throw new ApprovalInvariantError(`approval ${id} was pending but its job is not parked`);
        }
        if (decision === 'approved') {
          if (!(await repos.jobs.markReady(runId))) {
            throw new ApprovalInvariantError(
              `approval ${id} was pending but its job is not parked`,
            );
          }
        } else {
          // No worker holds a parked job, so the api ends the run itself (SAD 9d).
          if (!(await repos.jobs.endUnleased(runId))) {
            throw new ApprovalInvariantError(
              `approval ${id} was pending but its job is not parked`,
            );
          }
          const message = `Rejected at ${decided.approval.nodeId} by ${decider.by}`;
          await repos.steps.cancelUnleasedWaits(runId, { code: 'approval_rejected', message });
          const ended = await repos.runs.cancelUnleased(runId, {
            code: 'approval_rejected',
            message,
            node_id: decided.approval.nodeId,
          });
          if (!ended) throw new ApprovalInvariantError(`run ${runId} was already terminal`);
        }
        const run = await repos.runs.load(runId);
        if (run === null) throw new ApprovalInvariantError(`run ${runId} vanished`);
        log.info(
          {
            approval_id: id,
            run_id: runId,
            workflow_id: run.workflowId,
            decision,
            decided_via: decider.via,
            decided_by: decider.by,
          },
          'approval decided',
        );
        return ok({
          approval: { ...decided.approval, workflowId: run.workflowId },
          runStatus: run.status,
        });
      });
      if (result.ok && decision === 'rejected') deps.metrics?.runCancelled('reject');
      return result;
    },
  };
}
