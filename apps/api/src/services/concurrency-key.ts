import { createHash } from 'node:crypto';
import type { JobConcurrency, JobThrottle } from '@relay/db';
import { CONCURRENCY_KEY_MAX_CHARS, concurrencyKeyText } from '@relay/engine';

/**
 * The key and limit a new run's job carries (REQ-264, D-1694), from the trigger's `concurrency`
 * and the run's input; undefined when the definition sets none. A key longer than the column's
 * 200 characters is stored as its SHA-256, so two long keys still group apart.
 */
export function jobConcurrency(
  trigger: { readonly concurrency?: { readonly key: string; readonly limit: number } | undefined },
  input: unknown,
): JobConcurrency | undefined {
  const { concurrency } = trigger;
  if (concurrency === undefined) return undefined;
  return { key: queueKey(concurrency.key, input), limit: concurrency.limit };
}

/**
 * The throttle a new run's job carries (REQ-266, D-1697), by concurrency's key rules. Derived
 * from the definition and input every time, never from a job row: the claim clears a job's
 * throttle when it admits it, so a recovery child copying its source's job would escape it.
 */
export function jobThrottle(
  trigger: {
    readonly throttle?:
      { readonly key: string; readonly limit: number; readonly period_seconds: number } | undefined;
  },
  input: unknown,
): JobThrottle | undefined {
  const { throttle } = trigger;
  if (throttle === undefined) return undefined;
  return {
    key: queueKey(throttle.key, input),
    limit: throttle.limit,
    periodMs: throttle.period_seconds * 1000,
  };
}

/**
 * Both queue rules for a run's job, under the flags that allow them. The caller enqueues with
 * these values and derives the run's required features from the same ones, so a job can't carry
 * a rule its run doesn't tell workers about.
 */
export function jobQueueRules(
  trigger: Parameters<typeof jobConcurrency>[0] & Parameters<typeof jobThrottle>[0],
  input: unknown,
  flags: { readonly concurrencyKeys?: boolean; readonly throttleKeys?: boolean },
): { readonly concurrency?: JobConcurrency; readonly throttle?: JobThrottle } {
  const concurrency = flags.concurrencyKeys === true ? jobConcurrency(trigger, input) : undefined;
  const throttle = flags.throttleKeys === true ? jobThrottle(trigger, input) : undefined;
  return {
    ...(concurrency === undefined ? {} : { concurrency }),
    ...(throttle === undefined ? {} : { throttle }),
  };
}

function queueKey(template: string, input: unknown): string {
  const text = concurrencyKeyText(template, input);
  return text.length <= CONCURRENCY_KEY_MAX_CHARS
    ? text
    : `sha256:${createHash('sha256').update(text).digest('hex')}`;
}
