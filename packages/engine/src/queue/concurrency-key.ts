import { renderTemplate } from '../templates/resolve.js';

/**
 * A run's concurrency key text (REQ-264, D-1694), read once when it starts: the definition's
 * `key` with its `{{trigger.body...}}` paths filled in. A path the body doesn't have gives the
 * empty key, so those runs share one group rather than each escaping the limit. The caller
 * shortens a key past the column's 200 characters.
 */
export function concurrencyKeyText(key: string, body: unknown): string {
  const rendered = renderTemplate(key, { trigger: { body }, nodes: {} }, 'trigger.concurrency.key');
  return rendered.ok ? rendered.value : '';
}
