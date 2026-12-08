import { describe, expect, it } from 'vitest';
import { concurrencyKeyText } from '@relay/engine';

describe('concurrencyKeyText', () => {
  it('REQ-264: fills trigger.body paths into the key, read once from the run input', () => {
    expect(concurrencyKeyText('{{trigger.body.tenant_id}}', { tenant_id: 't_42' })).toBe('t_42');
    expect(concurrencyKeyText('org-{{trigger.body.org.id}}', { org: { id: 7 } })).toBe('org-7');
    expect(concurrencyKeyText('all-refunds', { anything: true })).toBe('all-refunds');
  });

  it('REQ-264: a path the body lacks groups the run under the empty key, never its own key', () => {
    expect(concurrencyKeyText('{{trigger.body.tenant_id}}', {})).toBe('');
    expect(concurrencyKeyText('t-{{trigger.body.tenant_id}}', { other: 1 })).toBe('');
    // A value that is itself a template stays literal text (REQ-018).
    expect(concurrencyKeyText('{{trigger.body.k}}', { k: '{{trigger.body.x}}' })).toBe(
      '{{trigger.body.x}}',
    );
  });
});
