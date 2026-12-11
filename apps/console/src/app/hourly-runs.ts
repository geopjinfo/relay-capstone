import type { WorkflowStatsRow } from '@relay/contract';

/** A workflow stats row's runs per hour (REQ-250, D-2362), oldest first. */
export interface HourlyRuns {
  readonly total: readonly number[];
  readonly failed: readonly number[];
}

const counts = (v: unknown): v is number[] =>
  Array.isArray(v) && v.every((n) => typeof n === 'number' && Number.isInteger(n) && n >= 0);

/*
 * Read with a shape check, as run-steps.ts reads `steps`: an api without the field, or a
 * malformed one, reads as no hours and the strip stays out.
 */
export function hourlyOf(row: WorkflowStatsRow): HourlyRuns | null {
  if (!('hourly' in row)) return null;
  const hourly: unknown = row.hourly;
  if (typeof hourly !== 'object' || hourly === null) return null;
  if (!('total' in hourly && 'failed' in hourly)) return null;
  const { total, failed } = hourly;
  if (!counts(total) || !counts(failed) || total.length !== failed.length || total.length === 0)
    return null;
  if (failed.some((f, i) => f > (total[i] ?? 0))) return null;
  return { total, failed };
}
