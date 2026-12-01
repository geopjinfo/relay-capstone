import { stringifySearch } from './search.js';

const PERCENT = new Intl.NumberFormat(undefined, { style: 'percent', maximumFractionDigits: 1 });

/** The runs list for one workflow over the last 24 hours, optionally one status (REQ-246). */
export function runsHref(workflowId: string, status?: 'failed'): string {
  return `#/runs${stringifySearch({ workflowId, range: '24h', ...(status === undefined ? {} : { status }) })}`;
}

/** A success rate as a percent, or a dash when no run has ended. */
export function formatRate(rate: number | null): string {
  return rate === null ? '–' : PERCENT.format(rate);
}
