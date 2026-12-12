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

/** The last answer of `read` for `ms`, with one read in flight at a time (D-2982). */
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
      last = read();
    }
    return last;
  };
}
