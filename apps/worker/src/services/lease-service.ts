import type { Repositories, UnitOfWork } from '@relay/db';
import type { Lease } from '@relay/engine';
import type { Logger } from '../observability/logger.js';

export interface LeaseSettings {
  readonly owner: string;
  readonly leaseMs: number;
  readonly heartbeatMs: number;
  /** Over this many reclaims a run ends `failed` with `max_reclaims_exceeded` (REQ-058). */
  readonly maxReclaims: number;
}

export interface LeaseServiceDeps {
  readonly log: Logger;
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
   * a release is not a successful checkpoint. Poison runs use their own release (T-WRK-11).
   */
  release(lease: Lease, delayMs: number): Promise<void>;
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
      const claimed = await repos.jobs.claimNext(settings.owner, settings.leaseMs);
      if (claimed === null) return { ok: true, lease: null, capped: null };
      const { lease, reclaimCount, lastError } = claimed;
      if (reclaimCount <= settings.maxReclaims) return { ok: true, lease, capped: null };
      const error = {
        code: 'max_reclaims_exceeded',
        message:
          `reclaimed ${String(reclaimCount)} times, over the cap of ${String(settings.maxReclaims)}` +
          (lastError === null ? '' : `; last error: ${lastError}`),
      };
      // Lock order under the claimed job row (D-067): runs was taken by the claim, then steps.
      await repos.steps.closeOpen(lease, 'failed', error);
      await repos.runs.advance(lease, { status: 'failed', error });
      await repos.jobs.finish(lease);
      return { ok: true, lease: null, capped: { lease, reclaimCount } };
    });

  return {
    settings,
    async claim() {
      for (let i = 0; i < MAX_CAPPED_PER_CLAIM; i += 1) {
        const result = await claimOnce();
        if (result.capped === null) return result.lease;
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
    async release(lease, delayMs) {
      // No fence: release has the same lease guard, and the fence would clear last_error.
      await uow.transaction(async (repos) => {
        await repos.jobs.release(lease, delayMs);
        return { ok: true };
      });
    },
  };
}
