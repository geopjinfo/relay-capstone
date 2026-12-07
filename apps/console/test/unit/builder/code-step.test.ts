import { describe, expect, it } from 'vitest';
import {
  caretPosition,
  indentText,
  inferSchema,
  inputHints,
} from '../../../src/builder/code-step.js';
import type { DataSource } from '../../../src/builder/data-sources.js';

const SOURCES: DataSource[] = [
  {
    kind: 'trigger',
    id: null,
    name: 'Input',
    availability: 'always',
    fields: [{ path: 'trigger.body.order_id', label: 'Order id', sample: 'ord_1' }],
  },
];

describe('code step helpers (REQ-498)', () => {
  it('REQ-498: infers a strict schema from a sample, merging array items', () => {
    expect(inferSchema({ a: 1, b: 'x', c: null, d: true })).toEqual({
      type: 'object',
      properties: {
        a: { type: 'integer' },
        b: { type: 'string' },
        c: { type: 'null' },
        d: { type: 'boolean' },
      },
      required: ['a', 'b', 'c', 'd'],
      additionalProperties: false,
    });
    // Items that disagree widen: integer and number make number, a key only some have is optional.
    expect(inferSchema([{ n: 1, k: 'a' }, { n: 1.5 }])).toEqual({
      type: 'array',
      items: {
        type: 'object',
        properties: { n: { type: 'number' }, k: { type: 'string' } },
        required: ['n'],
        additionalProperties: false,
      },
    });
    // Key order doesn't loosen a merged item.
    expect(
      inferSchema([
        { a: 1, b: 2 },
        { b: 2, a: 1 },
      ]),
    ).toMatchObject({
      items: { additionalProperties: false, required: ['a', 'b'] },
    });
    expect(inferSchema([])).toEqual({ type: 'array' });
    expect(inferSchema(['a', 1])).toEqual({ type: 'array', items: {} });
  });

  it('REQ-498: a sample cut at 100 keys leaves extra keys allowed, and deep values stay untyped', () => {
    const wide = Object.fromEntries(Array.from({ length: 101 }, (_, i) => [`k${String(i)}`, i]));
    const schema = inferSchema(wide);
    const properties: unknown = schema['properties'];
    expect(Object.keys(properties ?? {})).toHaveLength(100);
    expect(schema['additionalProperties']).toBe(true);
    let deep: unknown = 1;
    for (let i = 0; i < 10; i += 1) deep = { x: deep };
    expect(JSON.stringify(inferSchema(deep))).toContain('"x":{}');
  });

  it('REQ-498: input hints name the field a whole reference reads and type text as string', () => {
    const input = {
      order: '{{ trigger.body.order_id }}',
      note: 'Hi {{trigger.body.order_id}}',
      n: 3,
      gone: '{{nodes.x.output.y}}',
    };
    expect(inputHints(input, SOURCES)).toEqual([
      { key: 'order', from: 'Input › Order id', type: null, text: false, sample: 'ord_1' },
      { key: 'note', from: null, type: 'string', text: true },
      { key: 'n', from: null, type: 'integer', text: false },
      { key: 'gone', from: 'nodes.x.output.y', type: null, text: false },
    ]);
    // A simulated run's resolved input says what the code really got.
    expect(inputHints(input, SOURCES, { order: 12 })[0]?.type).toBe('integer');
    expect(inputHints('not an object', SOURCES)).toEqual([]);
  });

  it('REQ-498: Tab indents the caret or every selected line, Shift+Tab outdents', () => {
    expect(indentText('ab', 1, 1, false)).toEqual({ text: 'a  b', start: 3, end: 3 });
    const text = 'one\ntwo\nthree';
    // "one" to the middle of "two".
    expect(indentText(text, 0, 6, false)).toEqual({
      text: '  one\n  two\nthree',
      start: 2,
      end: 10,
    });
    expect(indentText('  one\n two', 2, 10, true)).toEqual({ text: 'one\ntwo', start: 0, end: 7 });
    // A caret inside a line's indent still outdents the whole indent.
    expect(indentText('  foo', 0, 0, true)).toEqual({ text: 'foo', start: 0, end: 0 });
    expect(indentText('  foo', 2, 2, true)).toEqual({ text: 'foo', start: 0, end: 0 });
    expect(indentText('a\n  two', 0, 3, true)).toEqual({ text: 'a\ntwo', start: 0, end: 2 });
    // A selection ending at the start of a line leaves that line alone.
    expect(indentText(text, 0, 4, false).text).toBe('  one\ntwo\nthree');
  });

  it('REQ-498: the caret position is 1-based line and column', () => {
    expect(caretPosition('ab\ncd', 0)).toEqual({ line: 1, column: 1 });
    expect(caretPosition('ab\ncd', 4)).toEqual({ line: 2, column: 2 });
  });
});
