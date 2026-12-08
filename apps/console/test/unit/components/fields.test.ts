import { describe, expect, it } from 'vitest';
import {
  FIELD_LIMITS,
  humaniseKey,
  readFields,
  type FieldValue,
} from '../../../src/components/fields.js';

const read = (value: unknown, schema?: unknown): FieldValue => readFields(value, schema, 'en-US');

const group = (value: FieldValue): Extract<FieldValue, { kind: 'group' }> => {
  if (value.kind !== 'group') throw new Error(`expected a group, got ${value.kind}`);
  return value;
};

const field = (value: FieldValue, key: string): FieldValue => {
  const found = group(value).fields.find((f) => f.key === key);
  if (found === undefined) throw new Error(`no field ${key}`);
  return found.value;
};

describe('Fields view model (REQ-360)', () => {
  it('REQ-360: keys read as sentence-case labels, with known acronyms upper-cased', () => {
    expect(humaniseKey('customer_email')).toBe('Customer email');
    expect(humaniseKey('orderId')).toBe('Order ID');
    expect(humaniseKey('HTTPStatus')).toBe('HTTP status');
    expect(humaniseKey('ai-confidence')).toBe('AI confidence');
    expect(humaniseKey('refund.url')).toBe('Refund URL');
    expect(humaniseKey('line2')).toBe('Line2');
    expect(humaniseKey('vip_customer')).toBe('VIP customer');
    expect(humaniseKey('__')).toBe('__');
    expect(humaniseKey('')).toBe('Unnamed field');
  });

  it('REQ-360: a currency code after a money word reads as a code, other suffixes as words', () => {
    expect(humaniseKey('amount_usd')).toBe('Amount USD');
    expect(humaniseKey('refundTotalEur')).toBe('Refund total EUR');
    // Not after a money word, so not a code: "usd" here is just a word.
    expect(humaniseKey('order_usd')).toBe('Order usd');
    expect(humaniseKey('total_all')).toBe('Total all');
  });

  it('REQ-360: a schema title names the field, and the key is kept', () => {
    const schema = {
      type: 'object',
      properties: { cat: { type: 'string', title: 'Ticket category' }, untitled: {} },
    };
    const fields = group(read({ cat: 'billing', untitled: 1, extra: true }, schema)).fields;
    expect(fields.map((f) => [f.key, f.label])).toEqual([
      ['cat', 'Ticket category'],
      ['untitled', 'Untitled'],
      ['extra', 'Extra'],
    ]);
  });

  it('REQ-360: titles are only read from the schema’s own properties, never inherited ones', () => {
    const fields = group(read({ constructor: 'x', toString: 'y' }, { properties: {} })).fields;
    expect(fields.map((f) => f.label)).toEqual(['Constructor', 'To string']);
    // A non-string or blank title falls back to the key.
    const odd = { properties: { a: { title: 3 }, b: { title: '  ' } } };
    expect(group(read({ a: 1, b: 2 }, odd)).fields.map((f) => f.label)).toEqual(['A', 'B']);
    const long = { properties: { a: { title: `  ${'t'.repeat(FIELD_LIMITS.title + 50)}  ` } } };
    expect(group(read({ a: 1 }, long)).fields[0]?.label).toBe('t'.repeat(FIELD_LIMITS.title));
  });

  it('REQ-360: scalars are typed: none, empty, yes or no, grouped numbers and text', () => {
    expect(read(null)).toEqual({ kind: 'none' });
    expect(read(undefined)).toEqual({ kind: 'none' });
    expect(read('')).toEqual({ kind: 'empty' });
    expect(read(true)).toEqual({ kind: 'boolean', value: true });
    expect(read(1234567.891)).toEqual({ kind: 'number', text: '1,234,567.891' });
    expect(read(0.1 + 0.2)).toEqual({ kind: 'number', text: '0.30000000000000004' });
    expect(read('plain words')).toEqual({ kind: 'text', text: 'plain words', cut: 0 });
  });

  it('REQ-360: money reads as currency from an ISO suffix or a sibling currency code', () => {
    expect(field(read({ amount_usd: 1250.5 }), 'amount_usd')).toEqual({
      kind: 'currency',
      text: '$1,250.50',
      code: 'USD',
    });
    expect(field(read({ refund_amount: 12, currency: 'eur' }), 'refund_amount')).toEqual({
      kind: 'currency',
      text: '€12.00',
      code: 'EUR',
    });
    expect(field(read({ totalPrice: 3.456, currencyCode: 'GBP' }), 'totalPrice')).toEqual({
      kind: 'currency',
      text: '£3.456',
      code: 'GBP',
    });
  });

  it('REQ-360: currency needs a money word and a real code, so counts and ids stay numbers', () => {
    expect(field(read({ count_usd: 3 }), 'count_usd').kind).toBe('number');
    expect(field(read({ amount: 3 }), 'amount').kind).toBe('number');
    expect(field(read({ amount: 3, currency: 'XYZ1' }), 'amount').kind).toBe('number');
    expect(field(read({ amount_abc: 3 }), 'amount_abc').kind).toBe('number');
    expect(field(read({ amount: '3', currency: 'USD' }), 'amount').kind).toBe('text');
    const siblings = read({
      tax_rate: 0.2,
      payment_id: 12345,
      due_days: 30,
      total_items: 3,
      amount_due: 9,
      currency: 'USD',
    });
    expect(
      ['tax_rate', 'payment_id', 'due_days', 'total_items'].map((k) => field(siblings, k).kind),
    ).toEqual(['number', 'number', 'number', 'number']);
    expect(field(siblings, 'amount_due')).toMatchObject({ kind: 'currency', text: '$9.00' });
    // ISO codes that are also words (Albanian lek, Turkish lira, Tongan pa'anga) aren't read from a suffix.
    const words = read({ total_all: 3, price_try: 4, fee_top: 5, fee_inr: 6 });
    expect(['total_all', 'price_try', 'fee_top'].map((k) => field(words, k).kind)).toEqual([
      'number',
      'number',
      'number',
    ]);
    expect(field(words, 'fee_inr')).toMatchObject({ kind: 'currency', code: 'INR' });
  });

  it('REQ-360: numbers too small or large for grouping are shown exactly, never rounded to zero', () => {
    expect(read(1e-25)).toEqual({ kind: 'number', text: '1e-25' });
    expect(read(1.5e21)).toEqual({ kind: 'number', text: '1.5e+21' });
    expect(read(-0)).toEqual({ kind: 'number', text: '0' });
    expect(read(0.000012345678901234568)).toEqual({
      kind: 'number',
      text: '0.000012345678901234568',
    });
    expect(read(1e-7)).toEqual({ kind: 'number', text: '1e-7' });
    expect(field(read({ amount_usd: 1e-9 }), 'amount_usd')).toMatchObject({ text: 'USD 1e-9' });
  });

  it('REQ-360: emails are typed from the schema format or their shape, and stay text', () => {
    expect(read('ana@example.com')).toEqual({ kind: 'email', text: 'ana@example.com' });
    expect(read('not an@email')).toMatchObject({ kind: 'text' });
    expect(read('x@y', { format: 'email' })).toEqual({ kind: 'email', text: 'x@y' });
    // A huge value claiming to be an email is text, so the text cap still applies.
    expect(read('x'.repeat(3000), { format: 'email' })).toMatchObject({ kind: 'text', cut: 1000 });
  });

  it('REQ-360: dates and date-times are typed, and invalid ones stay text', () => {
    expect(read('2026-12-05')).toEqual({ kind: 'date', text: 'Dec 5, 2026', raw: '2026-12-05' });
    expect(read('2026-02-30')).toMatchObject({ kind: 'text' });
    expect(read('2026-12-05T09:50:21Z')).toEqual({ kind: 'datetime', raw: '2026-12-05T09:50:21Z' });
    expect(read('2026-12-05T09:50:21.5+05:30')).toMatchObject({ kind: 'datetime' });
    expect(read('2026-12-05T09:50')).toMatchObject({ kind: 'text' });
    expect(read('soon', { format: 'date-time' })).toMatchObject({ kind: 'text' });
  });

  it('REQ-360: nested objects become groups and arrays become lists, with schema titles inside', () => {
    const schema = {
      properties: {
        customer: { properties: { tier: { title: 'Plan tier' } } },
        items: { items: { properties: { sku: { title: 'Product code' } } } },
      },
    };
    const value = read(
      { customer: { tier: 'gold' }, items: [{ sku: 'A1' }], tags: ['a', 2] },
      schema,
    );
    expect(group(field(value, 'customer')).fields[0]?.label).toBe('Plan tier');
    const items = field(value, 'items');
    expect(items.kind).toBe('list');
    if (items.kind !== 'list') return;
    expect(group(items.items[0] ?? { kind: 'none' }).fields[0]?.label).toBe('Product code');
    expect(field(value, 'tags')).toEqual({
      kind: 'list',
      items: [
        { kind: 'text', text: 'a', cut: 0 },
        { kind: 'number', text: '2' },
      ],
      more: 0,
    });
  });

  it('REQ-360: depth, entries and text length are capped, and the cut is counted', () => {
    let deep: unknown = 'bottom';
    for (let i = 0; i < FIELD_LIMITS.depth + 2; i += 1) deep = { next: deep };
    let node = read(deep);
    for (let i = 0; i < FIELD_LIMITS.depth; i += 1) node = field(node, 'next');
    expect(node).toEqual({ kind: 'too_deep' });

    const wide = Object.fromEntries(
      Array.from({ length: FIELD_LIMITS.entries + 7 }, (_, i) => [`k${String(i)}`, i]),
    );
    const wideGroup = group(read(wide));
    expect(wideGroup.fields).toHaveLength(FIELD_LIMITS.entries);
    expect(wideGroup.more).toBe(7);

    const long = read('x'.repeat(FIELD_LIMITS.text + 5));
    expect(long).toMatchObject({ kind: 'text', cut: 5 });
    if (long.kind === 'text') expect(long.text).toHaveLength(FIELD_LIMITS.text);
  });

  it('REQ-360: the whole tree stays under a row budget however wide each level is', () => {
    const level = (n: number): Record<string, unknown> =>
      Object.fromEntries(
        Array.from({ length: 40 }, (_, i) => [`k${String(i)}`, n === 0 ? i : level(n - 1)]),
      );
    let rows = 0;
    let more = 0;
    const walk = (v: FieldValue): void => {
      if (v.kind === 'group') {
        more += v.more;
        for (const f of v.fields) {
          rows += 1;
          walk(f.value);
        }
      } else if (v.kind === 'list') {
        more += v.more;
        for (const item of v.items) {
          rows += 1;
          walk(item);
        }
      }
    };
    walk(read(level(3)));
    expect(rows).toBeLessThanOrEqual(FIELD_LIMITS.rows);
    expect(more).toBeGreaterThan(0);
  });
});
