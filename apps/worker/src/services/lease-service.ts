import type { Repositories, UnitOfWork } from '@relay/db';
import {
  DomainError,
  LeaseLostError,
  maxReclaimsError,
  reclaimCapExceeded,
  type Lease,
} from '@relay/engine';
import type { Logger } from '../observability/logger.js';
import type { WorkerMetrics } from '../observability/metrics.js';

export interface LeaseSettings {
  readonly owner: string;
  readonly leaseMs: number;
  readonly heartbeatMs: number;
  /** Over this many reclaims a run ends `failed` with `max_reclaims_exceeded` (REQ-058). */
  readonly maxReclaims: number;
  /**
   * Engine features this worker can run (REQ-223b, D-313). The claim skips a run that needs one
   * it lacks; absent means none, so only runs that need nothing are claimed.
   */
  readonly features?: readonly string[];
}

export interface LeaseServiceDeps {
  readonly log: Logger;
  /** Claim wait, reclaims and cap endings; absent in tests that don't read them. */
  readonly metrics?: Pick<WorkerMetrics, 'claimed' | 'runEnded'>;
}

/** What a poison release did, for the one error log line (REQ-072). */
export interface PoisonRelease {
  /** The open step's seq, or the next one's when no row was open. */
  readonly stepSeq: number;
  readonly stepOpen: boolean;
  /** After this release's bump. */
  readonly reclaimCount: number;
  readonly delayMs: number;
}

/** Claim, renew and release a lease; each call is its own short transaction. */
export interface LeaseService {
  readonly settings: LeaseSettings;
  /**
   * The next due run, or null when there's nothing to do. A run claimed past the reclaim cap is
   * ended in the claim transaction and never returned.
   */
  claim(): Promise<Lease | null>;
  /** Throws LeaseLostError when another claim owns the run or the job was released. */
  heartbeat(lease: Lease): Promise<void>;
  /**
   * Hands the run back, due again after `delayMs`, on drain or stop. Keeps `jobs.last_error`:
   * a release is not a successful checkpoint. Poison runs use releasePoisoned.
   */
  release(lease: Lease, delayMs: number): Promise<void>;
  /**
   * The poison-run release (SAD 9g): one fenced transaction bumps `reclaim_count`, writes
   * `message` to `jobs.last_error` and makes the job due after `backoffMs(reclaimCount)`. The
   * next claim applies the reclaim cap. Null when the lease was already lost.
   */
  releasePoisoned(
    lease: Lease,
    message: string,
    backoffMs: (reclaimCount: number) => number,
  ): Promise<PoisonRelease | null>;
}

/** Bounds one claim() call, so a backlog of capped runs can't hold the loop. */
const MAX_CAPPED_PER_CLAIM = 10;

export function createLeaseService(
  uow: UnitOfWork<Repositories>,
  settings: LeaseSettings,
  deps: LeaseServiceDeps,
): LeaseService {
  // One transaction: claim, and if the run is past the cap, end it before anything runs.
  const claimOnce = () =>
    uow.transaction(async (repos) => {
      const claimed = await repos.jobs.claimNext(
        settings.owner,
        settings.leaseMs,
        settings.features ?? [],
      );
      if (claimed === null) return { ok: true, lease: null, capped: null, waitedMs: 0 };
      const { lease, reclaimCount, lastError, waitedMs } = claimed;
      if (!reclaimCapExceeded(reclaimCount, settings.maxReclaims)) {
        return { ok: true, lease, capped: null, waitedMs };
      }
      const error = maxReclaimsError(settings.maxReclaims, lastError);
      // Lock order under the claimed job row (D-067): runs was taken by the claim, then steps.
      await repos.steps.closeOpen(lease, 'failed', error);
      await repos.runs.advance(lease, { status: 'failed', error });
      await repos.jobs.finish(lease);
      return { ok: true, lease: null, capped: { lease, reclaimCount }, waitedMs };
    });

  return {
    settings,
    async claim() {
      for (let i = 0; i < MAX_CAPPED_PER_CLAIM; i += 1) {
        const result = await claimOnce();
        if (result.capped === null) {
          if (result.lease !== null) {
            deps.metrics?.claimed({ reclaimed: result.lease.reclaimed, waitedMs: result.waitedMs });
          }
          return result.lease;
        }
        deps.metrics?.claimed({
          reclaimed: result.capped.lease.reclaimed,
          waitedMs: result.waitedMs,
        });
        deps.metrics?.runEnded('failed');
        deps.log.error(
          {
            run_id: result.capped.lease.runId,
            lease_version: result.capped.lease.leaseVersion,
            reclaim_count: result.capped.reclaimCount,
          },
          'run ended: max_reclaims_exceeded',
        );
      }
      return null;
    },
    async heartbeat(lease) {
      await uow.transaction(async (repos) => {
        await repos.jobs.heartbeat(lease);
        return { ok: true };
      });
    },
    async releasePoisoned(lease, message, backoffMs) {
      try {
        const res = await uow.transaction(async (repos) => {
          // The job row first (D-067). The fence clears last_error; the release writes it again.
          await repos.jobs.fence(lease);
          await repos.runs.advance(lease, { countReclaim: true });
          const run = await repos.runs.load(lease.runId);
          if (run === null) {
            throw new DomainError('unreachable', `leased run ${lease.runId} is missing`);
          }
          const open = await repos.steps.findOpen(lease.runId);
          const delayMs = backoffMs(run.reclaimCount);
          await repos.jobs.releaseAfterError(lease, delayMs, message);
          return {
            ok: true,
            released: {
              // No open row: the error came while planning or running the next step.
              stepSeq: open?.stepSeq ?? run.stepsExecuted + 1,
              stepOpen: open !== null,
              reclaimCount: run.reclaimCount,
              delayMs,
            },
          };
        });
        return res.released;
      } catch (err) {
        // Another worker owns the run now, or it ended: nothing of ours to release.
        if (err instanceof LeaseLostError) return null;
        throw err;
      }
    },
    async release(lease, delayMs) {
      // No fence: release has the same lease guard, and the fence would clear last_error.
      await uow.transaction(async (repos) => {
        await repos.jobs.release(lease, delayMs);
        return { ok: true };
      });
    },
  };
}
