import type {
  ApprovalRepository,
  AuditRepository,
  CancelReason,
  JobRepository,
  RunRepository,
  RunStatus,
  StepRepository,
  UnitOfWork,
  WaitpointRepository,
} from '@relay/db';
import type { AuditSource } from '../lib/audit-source.js';
import type { Logger } from '../observability/logger.js';
import { recordAudit } from './audit.js';
import { fail, ok, type Result } from './result.js';
import type { ApiMetrics } from '../observability/metrics.js';

export interface CancelOutcome {
  readonly runId: string;
  /** `ended`: the api finished it (200). `requested`: a worker will, at its next checkpoint (202). */
  readonly kind: 'ended' | 'requested';
  readonly status: RunStatus;
  readonly cancelRequestedAt: Date | null;
}

export interface CancelService {
  /**
   * `reason` is set only by the limits sweeper (REQ-234): the run then records it as its error
   * code, so a timeout reads differently from a person's cancel.
   */
  cancel(
    runId: string,
    log: Logger,
    source: AuditSource,
    reason?: CancelReason,
  ): Promise<Result<CancelOutcome>>;
  /**
   * The same cancel inside the caller's transaction, for bulk cancel (REQ-232): the bulk
   * processor holds its item's lock in the same transaction, so the run and its item commit
   * together. `bulkActionId` goes into the audit row. The caller counts an `ended` outcome.
   */
  cancelIn(
    repos: CancelRepositories,
    runId: string,
    log: Logger,
    source: AuditSource,
    opts?: CancelInOptions,
  ): Promise<Result<CancelOutcome>>;
}

export interface CancelInOptions {
  readonly reason?: CancelReason;
  /** The bulk action this cancel is part of (REQ-232), recorded on its audit row. */
  readonly bulkActionId?: string;
}

/** Only what cancel touches, so a unit test can fake it (the full set satisfies it). */
export interface CancelRepositories {
  readonly jobs: Pick<JobRepository, 'lockForUpdate' | 'endUnleased' | 'makeDueNow'>;
  readonly runs: Pick<
    RunRepository,
    'load' | 'requestCancel' | 'limitCancelError' | 'cancelUnleased'
  >;
  readonly steps: Pick<StepRepository, 'hasOpenDispatching' | 'cancelUnleasedWaits'>;
  readonly approvals: Pick<ApprovalRepository, 'closePending'>;
  readonly waitpoints: Pick<WaitpointRepository, 'closePending'>;
  readonly audit: Pick<AuditRepository, 'append'>;
}

const TERMINAL: readonly RunStatus[] = ['succeeded', 'failed', 'cancelled'];
const CANCELLED = { code: 'cancelled', message: 'Cancelled on request' } as const;

class CancelInvariantError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CancelInvariantError';
  }
}

/** POST /runs/{id}/cancel, per the SAD 9h table, in one transaction that locks the job first. */
export function createCancelService(deps: {
  readonly uow: UnitOfWork<CancelRepositories>;
  /** Counts a run this cancel ended, after the commit (D-121). */
  readonly metrics?: Pick<ApiMetrics, 'runCancelled'>;
}): CancelService {
  const cancelIn: CancelService['cancelIn'] = async (repos, runId, log, source, opts = {}) => {
    const { reason } = opts;
    // Plain FOR UPDATE, no SKIP LOCKED: waits out a claim or checkpoint in progress (D-067).
    const job = await repos.jobs.lockForUpdate(runId);
    const run = await repos.runs.load(runId);
    if (job === null || run === null) return fail('not_found', `Run ${runId} not found`);
    if (TERMINAL.includes(run.status)) {
      return fail('run_already_terminal', `Run ${runId} is already ${run.status}`);
    }
    // Every path records when cancel was asked for; a second request keeps the first time.
    await repos.runs.requestCancel(runId, reason);
    // The first request's reason wins, so a person's cancel after a limit flag still ends the
    // run as the limit did, the same code the worker would record (D-381).
    const error = (await repos.runs.limitCancelError(runId)) ?? CANCELLED;

    let kind: CancelOutcome['kind'];
    if (job.state === 'leased') {
      // A worker holds it, even with an expired lease: it reads the flag after its fence.
      kind = 'requested';
    } else if (job.state === 'ready' && (await repos.steps.hasOpenDispatching(runId))) {
      // The call may have landed: only a re-send with the stored key may close that row, so
      // the next claim does it and its result checkpoint ends the run (SAD 9h).
      if (!(await repos.jobs.makeDueNow(runId))) {
        throw new CancelInvariantError(`job of run ${runId} changed under its row lock`);
      }
      kind = 'requested';
    } else if (job.state === 'ready' || job.state === 'parked') {
      await repos.approvals.closePending(runId);
      // Lock order jobs, approvals, waitpoints, runs: a delivery after this finds nothing pending.
      await repos.waitpoints.closePending(runId);
      if (!(await repos.jobs.endUnleased(runId))) {
        throw new CancelInvariantError(`job of run ${runId} changed under its row lock`);
      }
      await repos.steps.cancelUnleasedWaits(runId, error);
      if (!(await repos.runs.cancelUnleased(runId, error))) {
        throw new CancelInvariantError(`run ${runId} ended under its job's row lock`);
      }
      kind = 'ended';
    } else {
      // A done job belongs to a terminal run; the run status check above says otherwise.
      throw new CancelInvariantError(`run ${runId} is ${run.status} but its job is done`);
    }

    const after = await repos.runs.load(runId);
    if (after === null) throw new CancelInvariantError(`run ${runId} vanished`);
    // `requested`: a worker ends it at its next checkpoint; the run's row records how.
    await recordAudit(repos.audit, source, {
      area: 'runs',
      action: kind === 'ended' ? 'cancelled' : 'cancel_requested',
      targetType: 'run',
      targetId: runId,
      summary: {
        workflow_id: run.workflowId,
        before: { status: run.status },
        after: { status: after.status },
        ...(reason === undefined ? {} : { reason }),
        ...(opts.bulkActionId === undefined ? {} : { bulk_action_id: opts.bulkActionId }),
      },
    });
    log.info(
      {
        run_id: runId,
        workflow_id: run.workflowId,
        outcome: kind,
        job_state: job.state,
        ...(reason === undefined ? {} : { reason }),
      },
      'run cancel',
    );
    return ok({
      runId,
      kind,
      status: after.status,
      cancelRequestedAt: after.cancelRequestedAt,
    });
  };

  return {
    cancelIn,
    cancel: async (runId, log, source, reason) => {
      const result = await deps.uow.transaction((repos) =>
        cancelIn(repos, runId, log, source, reason === undefined ? {} : { reason }),
      );
      // A flagged leased run is ended, and counted, by the worker that holds it.
      if (result.ok && result.value.kind === 'ended') {
        deps.metrics?.runCancelled(reason === undefined ? 'cancel' : 'limit');
      }
      return result;
    },
  };
}
