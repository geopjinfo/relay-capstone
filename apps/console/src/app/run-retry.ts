import type { RunRetry, RunSummary } from '@relay/contract';

/** The row's retry; `max_attempts` is null from an api older than REQ-369 part two. */
export type ListRetry = Omit<RunRetry, 'max_attempts'> & { readonly max_attempts: number | null };

/*
 * A production run list row says which step waits to retry (REQ-369). The console's list type is
 * the graded row, and the contract's schemas stay out of the first load, so the field is read
 * with a plain shape check: anything else reads as no retry.
 */
export function retryOf(run: RunSummary): ListRetry | null {
  if (!('retry' in run)) return null;
  const retry: unknown = run.retry;
  if (
    typeof retry !== 'object' ||
    retry === null ||
    !('node_id' in retry && 'step_seq' in retry) ||
    !('failed_attempts' in retry && 'next_attempt_at' in retry)
  )
    return null;
  const { node_id, step_seq, failed_attempts, next_attempt_at } = retry;
  if (
    typeof node_id !== 'string' ||
    typeof step_seq !== 'number' ||
    typeof failed_attempts !== 'number' ||
    typeof next_attempt_at !== 'string' ||
    Number.isNaN(Date.parse(next_attempt_at))
  )
    return null;
  const max: unknown = 'max_attempts' in retry ? retry.max_attempts : null;
  const max_attempts = typeof max === 'number' && Number.isInteger(max) && max >= 1 ? max : null;
  return { node_id, step_seq, failed_attempts, max_attempts, next_attempt_at };
}

const CLOCK = new Intl.DateTimeFormat(undefined, { timeStyle: 'short' });
const DAY_CLOCK = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' });

const sameLocalDay = (a: Date, b: Date): boolean =>
  a.getFullYear() === b.getFullYear() &&
  a.getMonth() === b.getMonth() &&
  a.getDate() === b.getDate();

/**
 * "attempt 3 of 5" (the cap left out when the api didn't send one) and when it runs, against
 * the list's read time `now`: "at 14:02" today, with the date when the backoff crosses
 * midnight, and "due now" once the time has passed (the worker just hasn't picked it up yet).
 */
export function retryLabel(retry: ListRetry, now: number): { attempt: string; when: string } {
  const at = new Date(retry.next_attempt_at);
  let when: string;
  if (at.getTime() <= now) when = 'due now';
  else if (sameLocalDay(at, new Date(now))) when = `at ${CLOCK.format(at)}`;
  else when = `at ${DAY_CLOCK.format(at)}`;
  const next = `attempt ${String(retry.failed_attempts + 1)}`;
  return {
    attempt: retry.max_attempts === null ? next : `${next} of ${String(retry.max_attempts)}`,
    when,
  };
}
