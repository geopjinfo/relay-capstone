import type {
  AuditRepository,
  JobRepository,
  UnitOfWork,
  Waitpoint,
  WaitpointRepository,
} from '@relay/db';
import type { AuditSource } from '../lib/audit-source.js';
import type { Logger } from '../observability/logger.js';
import { recordAudit } from './audit.js';
import { fail, ok, type Result } from './result.js';

/** What controllers see of a waitpoint; they never import the db package. */
export type WaitpointView = Waitpoint;

export interface DeliveryInput {
  readonly name: string;
  readonly key: string;
  readonly payload: Readonly<Record<string, unknown>> | null;
}

export interface DeliveryView {
  readonly delivered: readonly WaitpointView[];
  /** The cap cut the delivery short; another call wakes the rest. */
  readonly truncated: boolean;
}

export interface WaitpointService {
  deliver(input: DeliveryInput, log: Logger, source: AuditSource): Promise<Result<DeliveryView>>;
  complete(
    id: string,
    payload: Readonly<Record<string, unknown>> | null,
    log: Logger,
    source: AuditSource,
  ): Promise<Result<WaitpointView>>;
}

/** Only what delivery touches, so a unit test can fake it (the full set satisfies it). */
export interface WaitpointRepositories {
  readonly waitpoints: Pick<
    WaitpointRepository,
    'pendingRunIds' | 'findRunId' | 'receiveForRun' | 'completeById'
  >;
  readonly jobs: Pick<JobRepository, 'lockForUpdate' | 'makeDueNow'>;
  readonly audit: Pick<AuditRepository, 'append'>;
}

/**
 * Delivery for wait_event (REQ-284, D-1190, D-1192). Every write locks the run's job row first,
 * then moves the waitpoint from pending, so it serialises with the worker's settle and with
 * cancel (lock order jobs, approvals, waitpoints, runs). The job is parked as `ready` until the
 * deadline; making it due now hands the run to the next free worker. When a worker already holds
 * it, the received row is what its settle reads, so there is nothing more to do.
 */
export function createWaitpointService(deps: {
  readonly uow: UnitOfWork<WaitpointRepositories>;
  /** Runs one call wakes at most; the contract's MAX_WAIT_EVENT_DELIVERIES. */
  readonly maxDeliveries: number;
}): WaitpointService {
  const { uow } = deps;

  async function audited(
    repos: WaitpointRepositories,
    source: AuditSource,
    action: 'event_delivered' | 'waitpoint_completed',
    w: Waitpoint,
  ): Promise<void> {
    // Names and ids only: the payload is caller data and stays out of the audit log.
    await recordAudit(repos.audit, source, {
      area: 'runs',
      action,
      targetType: 'waitpoint',
      targetId: w.id,
      summary: { run_id: w.runId, node_id: w.nodeId, event: w.event },
    });
  }

  return {
    async deliver(input, log, source) {
      // A plain read: each run is then locked and delivered in its own short transaction, so one
      // busy run never holds the others' job locks.
      const read = await uow.transaction(async (repos) =>
        ok(await repos.waitpoints.pendingRunIds(input.name, input.key, deps.maxDeliveries + 1)),
      );
      if (!read.ok) return read;
      const runIds = read.value;
      const truncated = runIds.length > deps.maxDeliveries;
      const delivered: Waitpoint[] = [];
      for (const runId of runIds.slice(0, deps.maxDeliveries)) {
        const w = await uow.transaction(async (repos) => {
          // The lock is what matters; a missing job can't happen for a running run, and the
          // update below requires one.
          await repos.jobs.lockForUpdate(runId);
          // Null when it timed out, was cancelled or another delivery won since the read.
          const received = await repos.waitpoints.receiveForRun(
            runId,
            input.name,
            input.key,
            input.payload,
          );
          if (received === null) return ok(null);
          await repos.jobs.makeDueNow(runId);
          await audited(repos, source, 'event_delivered', received);
          return ok(received);
        });
        if (w.ok && w.value !== null) delivered.push(w.value);
      }
      log.info(
        { event: input.name, delivered: delivered.length, truncated },
        'wait event delivered',
      );
      return ok({ delivered, truncated });
    },

    complete: (id, payload, log, source) =>
      uow.transaction(async (repos) => {
        // A plain read first, so the job row is locked before the waitpoint (D-067).
        const runId = await repos.waitpoints.findRunId(id);
        if (runId === null) return fail('not_found', `Waitpoint ${id} not found`);
        await repos.jobs.lockForUpdate(runId);
        const outcome = await repos.waitpoints.completeById(id, payload);
        if (outcome.kind === 'not_pending') {
          return outcome.exists
            ? fail('waitpoint_not_pending', `Waitpoint ${id} is no longer pending`)
            : fail('not_found', `Waitpoint ${id} not found`);
        }
        await repos.jobs.makeDueNow(runId);
        await audited(repos, source, 'waitpoint_completed', outcome.waitpoint);
        log.info({ waitpoint_id: id, run_id: runId }, 'waitpoint completed');
        return ok(outcome.waitpoint);
      }),
  };
}
