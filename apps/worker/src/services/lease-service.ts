import type { Repositories, UnitOfWork } from '@relay/db';
import type { Lease } from '@relay/engine';

export interface LeaseSettings {
  readonly owner: string;
  readonly leaseMs: number;
  readonly heartbeatMs: number;
}

/** Claim, renew and release a lease; each call is its own short transaction. */
export interface LeaseService {
  readonly settings: LeaseSettings;
  /** The next due run, or null when there's nothing to do. */
  claim(): Promise<Lease | null>;
  /** Throws LeaseLostError when another claim owns the run or the job was released. */
  heartbeat(lease: Lease): Promise<void>;
  /** Hands the run back, due again after `delayMs`; used on drain and for poison runs. */
  release(lease: Lease, delayMs: number): Promise<void>;
}

export function createLeaseService(
  uow: UnitOfWork<Repositories>,
  settings: LeaseSettings,
): LeaseService {
  return {
    settings,
    async claim() {
      const result = await uow.transaction(async (repos) => ({
        ok: true,
        claim: await repos.jobs.claimNext(settings.owner, settings.leaseMs),
      }));
      // TODO(REQ-058): apply the reclaim cap here once T-DB-09 lands.
      return result.claim?.lease ?? null;
    },
    async heartbeat(lease) {
      await uow.transaction(async (repos) => {
        await repos.jobs.heartbeat(lease);
        return { ok: true };
      });
    },
    async release(lease, delayMs) {
      await uow.transaction(async (repos) => {
        await repos.jobs.fence(lease);
        await repos.jobs.release(lease, delayMs);
        return { ok: true };
      });
    },
  };
}
