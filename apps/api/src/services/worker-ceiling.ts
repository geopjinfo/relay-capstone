import type { HealthRepository, UnitOfWork } from '@relay/db';
import type { Logger } from '../observability/logger.js';

const PREFIX = 'failed_run_recovery_ceiling:';

/** The ceiling in a worker's `recoveryCeilingFeature` string, or null for any other feature. */
export function parseCeilingFeature(feature: string): number | null {
  if (!feature.startsWith(PREFIX)) return null;
  const digits = feature.slice(PREFIX.length);
  if (!/^\d+$/.test(digits)) return null;
  const n = Number(digits);
  return Number.isSafeInteger(n) && n > 0 ? n : null;
}

/** The lowest ceiling any live worker advertises; null when none advertises one. */
export function lowestWorkerCeiling(workers: readonly (readonly string[] | null)[]): number | null {
  let lowest: number | null = null;
  for (const features of workers) {
    for (const f of features ?? []) {
      const n = parseCeilingFeature(f);
      if (n !== null && (lowest === null || n < lowest)) lowest = n;
    }
  }
  return lowest;
}

/** A run stops at the lower of the api's ceiling and the lowest one a live worker holds. */
export function effectiveStepCeiling(apiCeiling: number, workerLowest: number | null): number {
  return workerLowest === null ? apiCeiling : Math.min(apiCeiling, workerLowest);
}

/**
 * The last answer of `read` for `ms`, with one read in flight at a time (D-2982). A read that
 * fails is dropped at once, so the next call tries again instead of repeating the failure.
 */
export function cachedFor<T>(
  ms: number,
  read: () => Promise<T>,
  now: () => number = Date.now,
): () => Promise<T> {
  let at = -Infinity;
  let last: Promise<T> | undefined;
  return () => {
    const t = now();
    if (last === undefined || t - at >= ms) {
      at = t;
      const p = Promise.resolve().then(read);
      last = p;
      p.catch(() => {
        if (last === p) last = undefined;
      });
    }
    return last;
  };
}

// /ops/flags is read on every console boot; one presence read per window is plenty.
const WORKER_READ_MS = 30_000;

/**
 * The live workers' features from the presence rows System health reads, cached for 30 s. The
 * console reads flags at boot, so a failed read logs and reports no workers (the api's ceiling),
 * and isn't cached: the next request reads again.
 */
export function workerFeaturesRead(
  uow: UnitOfWork<{ readonly health: HealthRepository }>,
  freshSeconds: number,
  log: Pick<Logger, 'warn'>,
): () => Promise<readonly (readonly string[] | null)[]> {
  const read = cachedFor(WORKER_READ_MS, async () => {
    const snapshot = await uow.transaction(async ({ health }) => ({
      ok: true,
      workers: (await health.snapshot(freshSeconds)).workers,
    }));
    return snapshot.workers.map((x) => x.features);
  });
  return async () => {
    try {
      return await read();
    } catch (err) {
      log.warn({ err }, 'worker presence read for step_ceiling failed');
      return [];
    }
  };
}
