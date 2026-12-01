import type { RunStatus } from '@relay/contract';

/** SAD 5.3: run detail every 2 s until terminal; lists every 5 s and on window focus. */
export const RUN_POLL_MS = 2000;
export const LIST_POLL_MS = 5000;
/** Facet counts on the runs list (REQ-246): a window's totals, so every 30 s is plenty. */
export const COUNTS_POLL_MS = 30_000;

const TERMINAL: readonly RunStatus[] = ['succeeded', 'failed', 'cancelled'];

export function isTerminal(status: RunStatus): boolean {
  return TERMINAL.includes(status);
}
