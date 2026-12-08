import { describe, expect, it } from 'vitest';
import { anonymise, stringsIn } from '../../../src/lib/anonymise.js';

describe('sample anonymisation', () => {
  it('REQ-345: replaces every string leaf by a placeholder of the same shape and lists each one', () => {
    const out = anonymise({
      email: 'jane@acme.io',
      when: '2025-03-04T10:11:12Z',
      day: '2025-03-04',
      link: 'https://acme.io/orders/9',
      items: [{ sku: 'SKU-1', qty: 2, gift: true }],
      note: null,
    });
    expect(out.value).toEqual({
      email: 'user1@example.com',
      when: '2026-01-01T00:00:00Z',
      day: '2026-01-01',
      link: 'https://example.com/4',
      items: [{ sku: 'text 5', qty: 2, gift: true }],
      note: null,
    });
    expect(out.pointers).toEqual(['/email', '/when', '/day', '/link', '/items/0/sku']);
  });

  it('REQ-345: keeps the strings the definition spells out, and maps equal strings alike', () => {
    const keep = stringsIn({ params: { right: 'gold', left: '{{trigger.body.tier}}' } });
    const out = anonymise({ tier: 'gold', a: 'Jane', b: 'Jane', 'k/~': 'x' }, keep);
    expect(out.value).toEqual({ tier: 'gold', a: 'text 1', b: 'text 1', 'k/~': 'text 2' });
    expect(out.pointers).toEqual(['/a', '/b', '/k~1~0']);
  });

  it('REQ-345: a sample nested past the limit fails closed instead of passing through', () => {
    let deep: unknown = 'secret';
    for (let i = 0; i < 70; i++) deep = { d: deep };
    expect(() => anonymise(deep)).toThrow(/deeper than 64/);
  });
});
