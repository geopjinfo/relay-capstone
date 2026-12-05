import type {
  ApprovalPageQuery,
  ApprovalRepository,
  AuditRepository,
  PageKey,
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
import { roleOnWorkflow, type Actor } from '../lib/permissions.js';
import type { AuditSource } from '../lib/audit-source.js';
import type { Logger } from '../observability/logger.js';
import { recordAudit } from './audit.js';
import { fail, ok, type Result } from './result.js';
import { decodePageCursor, encodePageCursor } from '../lib/page-cursor.js';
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

export interface ApprovalPageView {
  readonly approvals: readonly ApprovalView[];
  /** Pass back as `cursor`; null on the last page. */
  readonly nextCursor: string | null;
}

export interface ApprovalPageRequest {
  readonly status?: ApprovalStatus;
  readonly limit: number;
  readonly cursor?: string;
}

export interface ApprovalService {
  list(status: ApprovalStatus | undefined): Promise<Result<readonly ApprovalView[]>>;
  /** One approval by id (REQ-227). */
  get(id: string): Promise<Result<ApprovalView>>;
  /** The keyset-paged list (REQ-225); a cursor only works with the status it was issued for. */
  listPage(req: ApprovalPageRequest): Promise<Result<ApprovalPageView>>;
  decide(
    id: string,
    decision: Decision,
    request: DecisionInput,
    log: Logger,
    source: AuditSource,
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
 * they hold on this workflow: their workspace role, narrowed by a project grant or raised by a
 * workflow grant there (`roleOnWorkflow`).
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
    role: roleOnWorkflow(actor, workflowId),
    ...comment,
  };
}

/** Only what the decision touches, so a unit test can fake it (the full set satisfies it). */
export interface ApprovalRepositories {
  readonly approvals: Pick<
    ApprovalRepository,
    'list' | 'listPage' | 'getListed' | 'findRunId' | 'decidePending'
  >;
  readonly jobs: Pick<JobRepository, 'lockForUpdate' | 'markReady' | 'endUnleased'>;
  readonly steps: Pick<StepRepository, 'cancelUnleasedWaits'>;
  readonly runs: Pick<RunRepository, 'load' | 'cancelUnleased'>;
  readonly audit: Pick<AuditRepository, 'append'>;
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

const CURSOR_LIST = 'approvals';
// The cursor names the status it was issued for; '*' is the unfiltered list.
const ALL = '*';

export function createApprovalService(deps: {
  readonly uow: UnitOfWork<ApprovalRepositories>;
  /** `toApprovalPageKey` from the db package: checks a decoded cursor's parts, null if forged. */
  readonly pageKey: (createdAt: string, id: string) => PageKey | null;
  /** Counts a run a reject ended, after the commit (D-121). */
  readonly metrics?: Pick<ApiMetrics, 'runCancelled'>;
  /** RELAY_NO_SELF_APPROVAL (REQ-214): the person who started a run can't decide its gates. */
  readonly noSelfApproval?: boolean;
}): ApprovalService {
  const { uow } = deps;
  return {
    list: (status) => uow.transaction(async (repos) => ok(await repos.approvals.list(status))),

    get: (id) =>
      uow.transaction(async (repos) => {
        const approval = await repos.approvals.getListed(id);
        return approval === null ? fail('not_found', `Approval ${id} not found`) : ok(approval);
      }),

    async listPage(req) {
      const tag = req.status ?? ALL;
      let after: PageKey | null = null;
      if (req.cursor !== undefined) {
        const parts = decodePageCursor(CURSOR_LIST, 3, req.cursor);
        after = parts === null ? null : deps.pageKey(parts[0] ?? '', parts[1] ?? '');
        if (after === null) return fail('invalid_request', 'cursor is not one this api issued');
        // Pending pages oldest first and the rest newest first, so another status's cursor
        // would point the wrong way.
        if (parts?.[2] !== tag)
          return fail('invalid_request', 'cursor was issued for a different status');
      }
      const query: ApprovalPageQuery = {
        limit: req.limit,
        ...(req.status === undefined ? {} : { status: req.status }),
        ...(after === null ? {} : { after }),
      };
      return uow.transaction(async (repos) => {
        const page = await repos.approvals.listPage(query);
        return ok({
          approvals: page.approvals,
          nextCursor:
            page.next === null
              ? null
              : encodePageCursor(CURSOR_LIST, [page.next.createdAt, page.next.id, tag]),
        });
      });
    },

    decide: async (id, decision, request, log, source) => {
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
        // Last, after the jobs, approvals, runs locks (D-067). The comment is the decider's own
        // words, already bounded by the contract; it is what a reviewer reads in the log.
        await recordAudit(repos.audit, source, {
          area: 'approvals',
          action: decision,
          targetType: 'approval',
          targetId: id,
          summary: {
            run_id: runId,
            workflow_id: run.workflowId,
            node_id: decided.approval.nodeId,
            ...(request.comment === undefined ? {} : { comment: request.comment }),
            after: { run_status: run.status },
          },
        });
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
