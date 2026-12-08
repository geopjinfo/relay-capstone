import type { RunRetry, RunSummary } from '@relay/contract';

/*
 * A production run list row says which step waits to retry (REQ-369). The console's list type is
 * the graded row, and the contract's schemas stay out of the first load, so the field is read
 * with a plain shape check: anything else reads as no retry.
 */
export function retryOf(run: RunSummary): RunRetry | null {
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
  return { node_id, step_seq, failed_attempts, next_attempt_at };
}

const CLOCK = new Intl.DateTimeFormat(undefined, { timeStyle: 'short' });

/** "attempt 3" and "14:02": the attempt that runs next and when, in local time. */
export function retryLabel(retry: RunRetry): { attempt: string; at: string } {
  return {
    attempt: `attempt ${String(retry.failed_attempts + 1)}`,
    at: CLOCK.format(new Date(retry.next_attempt_at)),
  };
}
