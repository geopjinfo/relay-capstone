import type { StepError } from '../types.js';
import { baseDelayMs, type RetryPolicy } from '../retry/retry-policy.js';

function checkCount(name: string, value: number, min: number): void {
  if (!Number.isInteger(value) || value < min) {
    throw new RangeError(`${name} must be an integer of at least ${String(min)}`);
  }
}

/**
 * The claim transaction asks this after bumping runs.reclaim_count (SAD 9g, D-082). Over the cap,
 * it ends the run failed instead of running it, so a run that kills its worker every time stops.
 */
export function reclaimCapExceeded(reclaimCount: number, maxReclaims: number): boolean {
  checkCount('reclaimCount', reclaimCount, 0);
  checkCount('maxReclaims', maxReclaims, 1);
  return reclaimCount > maxReclaims;
}

/** runs.error for a run the reclaim cap ended; carries jobs.last_error so an operator sees the cause (REQ-072). */
export function maxReclaimsError(maxReclaims: number, lastError: string | null): StepError {
  const base = `Run was reclaimed more than ${String(maxReclaims)} times`;
  return {
    code: 'max_reclaims_exceeded',
    message: lastError === null || lastError === '' ? base : `${base}; last error: ${lastError}`,
  };
}

/**
 * Delay before a poison-released job is claimable again: the step-retry shape on the bumped
 * reclaim_count (SAD 9g step 3). Jitter, if any, is the worker's, as for retries.
 */
export function reclaimBackoffMs(reclaimCount: number, policy: RetryPolicy): number {
  checkCount('reclaimCount', reclaimCount, 1);
  return baseDelayMs(reclaimCount, policy);
}
