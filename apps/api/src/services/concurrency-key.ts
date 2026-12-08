import { createHash } from 'node:crypto';
import type { JobConcurrency } from '@relay/db';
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
  const text = concurrencyKeyText(concurrency.key, input);
  const key =
    text.length <= CONCURRENCY_KEY_MAX_CHARS
      ? text
      : `sha256:${createHash('sha256').update(text).digest('hex')}`;
  return { key, limit: concurrency.limit };
}
