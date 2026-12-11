import type { RunStatus } from '@relay/contract';
import type { Live } from '../app/live.js';

/** SAD 5.3: run detail every 2 s until terminal; lists every 5 s and on window focus. */
export const RUN_POLL_MS = 2000;
export const LIST_POLL_MS = 5000;
/** Facet counts on the runs list (REQ-246): a window's totals, so every 30 s is plenty. */
export const COUNTS_POLL_MS = 30_000;

const TERMINAL: readonly RunStatus[] = ['succeeded', 'failed', 'cancelled'];

export function isTerminal(status: RunStatus): boolean {
  return TERMINAL.includes(status);
}

/** A v2 list with nothing left to change on screen polls this slowly (REQ-253a). */
export const IDLE_POLL_MS = 10_000;
/** The slowest a failing poll backs off to. */
export const MAX_BACKOFF_MS = 30_000;

/**
 * How often a query polls (REQ-253a). A token tab has no `live`, so it gets `base` exactly, as
 * v1's graded tests pin. A signed-in tab stops while paused, backs off to four times the base
 * (at most 30 s) while the last poll failed, and slows to 10 s while `idle()`, which a token
 * tab never calls. A hidden tab
 * doesn't poll at all: TanStack Query's `refetchIntervalInBackground` stays false.
 */
export function pollInterval(
  base: number,
  live: { paused: boolean } | null,
  state: { status: 'pending' | 'error' | 'success' },
  idle: () => boolean = () => false,
): number | false {
  if (live === null) return base;
  if (live.paused) return false;
  if (state.status === 'error') return Math.max(base, Math.min(base * 4, MAX_BACKOFF_MS));
  return idle() ? Math.max(base, IDLE_POLL_MS) : base;
}

const SAFETY_POLL_MS = 60_000;

function safetyPollInterval(startedAt: number, now: number): number {
  const elapsed = Math.max(0, now - startedAt);
  const remaining = SAFETY_POLL_MS - (elapsed % SAFETY_POLL_MS);
  return remaining === 0 ? SAFETY_POLL_MS : remaining;
}

/** Status comes from the feed. Occasionally reread fields the feed cannot describe. */
export function runPollInterval(
  base: number,
  live: Live | null,
  state: Parameters<typeof pollInterval>[2],
  idle?: () => boolean,
): number | false {
  if (live?.feed === 'streaming') {
    return live.paused ? false : safetyPollInterval(live.safetyPollStartedAt, Date.now());
  }
  return pollInterval(base, live, state, idle);
}

/** Window-focus refetches follow the pause too; a token tab keeps v1's. */
export function focusRefetch(live: { paused: boolean } | null): boolean {
  return live === null || !live.paused;
}
