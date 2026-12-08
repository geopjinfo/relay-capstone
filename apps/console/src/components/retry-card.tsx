import type { JSX } from 'react';
import type { Step, StepRetries, StepRetryAttempt, StepRetryPolicy } from '@relay/contract';
import { useStepRetries } from '../hooks/use-runs.js';
import { formatDuration, Time } from './time.js';

/** Only steps that retried, are waiting to, or stopped on an error have anything to explain. */
export function hasRetryStory(step: Pick<Step, 'attempt' | 'status'>): boolean {
  return step.attempt > 1 || step.status === 'failed' || step.status === 'retry_wait';
}

function policyText(p: StepRetryPolicy): string {
  const waits = `waits start at ${formatDuration(p.base_ms)} and double up to ${formatDuration(p.cap_ms)}`;
  const attempts = `up to ${String(p.max_attempts)} attempt${p.max_attempts === 1 ? '' : 's'}`;
  if (p.source === 'worker') return `Worker rule: ${attempts}; ${waits}.`;
  const on =
    p.retry_on === null || p.retry_on.length === 0
      ? 'retries nothing'
      : `retries ${p.retry_on.join(', ')}`;
  return `This step's retry policy, version ${String(p.version ?? 0)}: ${attempts}, ${on}; ${waits}.`;
}

function stopText(a: StepRetryAttempt, p: StepRetryPolicy): string {
  const code = a.error_code ?? 'this error';
  switch (a.reason) {
    case 'permanent_code':
      return `Not retried: ${code} comes out the same on every try.`;
    case 'permanent_status':
      return `Not retried: HTTP ${String(a.status)} means the request itself was refused.`;
    case 'not_in_retry_on':
      return `Not retried: the step's policy doesn't list ${code}.`;
    case 'attempts_exhausted':
      return `Not retried: all ${String(p.max_attempts)} attempts were used.`;
    case 'not_retryable_here':
      return 'Not retried: this step treats the failure as final, so a send is not repeated.';
    case 'transient':
    case null:
      return '';
  }
}

function attemptText(a: StepRetryAttempt, p: StepRetryPolicy): string {
  const label = `Attempt ${String(a.attempt)}`;
  const error = a.error_code === null ? '' : ` (${a.error_code})`;
  switch (a.outcome) {
    case 'retried': {
      const wait =
        a.backoff_ms === null
          ? ''
          : ` after a wait between ${formatDuration(a.backoff_ms.min)} and ${formatDuration(a.backoff_ms.max + 1)}`;
      return `${label}: failed${error}, a temporary error, so it was retried${wait}.`;
    }
    case 'succeeded':
      return `${label}: succeeded.`;
    case 'failed':
      return `${label}: failed${error}. ${stopText(a, p)}`;
    case 'stopped':
      return `${label}: stopped${error} when the run was cancelled.`;
    case 'in_progress':
      return `${label}: running now.`;
  }
}

function RetryBody(props: { data: StepRetries }): JSX.Element {
  const { policy, attempts, next_attempt_at } = props.data;
  return (
    <>
      <p className="m-0">{policyText(policy)}</p>
      <ol className="m-0 grid gap-1 pl-5">
        {attempts.map((a) => (
          <li key={a.attempt}>{attemptText(a, policy)}</li>
        ))}
      </ol>
      {next_attempt_at !== null && (
        <p className="m-0">
          Next attempt at <Time value={next_attempt_at} />.
        </p>
      )}
    </>
  );
}

/**
 * The step's retries in words (REQ-386): the policy it ran under, each attempt's class and wait,
 * and why the last one stopped. Production only; the caller decides when to show it.
 */
export function RetryCard(props: { runId: string; step: Step }): JSX.Element {
  const read = useStepRetries(props.runId, props.step);
  return (
    <section
      aria-labelledby={`retries-${String(props.step.step_seq)}`}
      className="grid gap-2 rounded-control border border-border p-2 text-sm"
    >
      <h3 id={`retries-${String(props.step.step_seq)}`} className="m-0 text-sm">
        Retries
      </h3>
      {read.data !== undefined ? (
        <RetryBody data={read.data} />
      ) : read.isError ? (
        <p className="m-0 text-fg-muted">
          The retry details couldn&apos;t be read: {read.error.message}
        </p>
      ) : (
        <p className="m-0 text-fg-muted">Reading the retry details…</p>
      )}
    </section>
  );
}
