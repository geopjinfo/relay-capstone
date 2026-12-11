import type { RunSummary } from '@relay/contract';

/** A production run row's step counts (REQ-227, D-2359). */
export interface RowStepCounts {
  readonly total: number;
  readonly succeeded: number;
}

const count = (v: unknown): v is number => typeof v === 'number' && Number.isInteger(v) && v >= 0;

/*
 * The console's list type is the graded row, and the contract's schemas stay out of the first
 * load, so the production field is read with a shape check, as run-retry.ts reads `retry`. A
 * graded api, an older one or a malformed value reads as no counts, and the cell stays empty.
 */
export function stepCountsOf(run: RunSummary): RowStepCounts | null {
  if (!('steps' in run)) return null;
  const steps: unknown = run.steps;
  if (typeof steps !== 'object' || steps === null) return null;
  if (!('total' in steps && 'succeeded' in steps)) return null;
  const { total, succeeded } = steps;
  if (!count(total) || !count(succeeded) || succeeded > total) return null;
  return { total, succeeded };
}
