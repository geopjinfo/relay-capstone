import { describe, expect, it } from 'vitest';
import { createInputChecker, PATH_SEGMENT_MAX } from '../../../src/lib/input-check.js';

const schema = {
  type: 'object',
  required: ['text'],
  properties: {
    text: { type: 'string', minLength: 1 },
    'a/b': { type: 'number' },
    items: { type: 'array', items: { type: 'object', required: ['sku'] } },
  },
  additionalProperties: false,
};

describe('trigger input check (REQ-622)', () => {
  it('REQ-622: a matching body has no problems', () => {
    expect(
      createInputChecker().check('wf', 1, schema, { text: 'hi', items: [{ sku: 'x' }] }),
    ).toEqual([]);
  });

  it('REQ-622: names the first failing field as trigger.body.<path>, a missing one by its own name', () => {
    const at = (body: Record<string, unknown>) =>
      createInputChecker()
        .check('wf', 1, schema, body)
        .map((p) => [p.code, p.path]);
    expect(at({ 'a/b': 'nope', items: [{ sku: 'x' }, {}], extra: true })).toEqual([
      ['input_invalid', 'trigger.body.text'],
    ]);
    expect(at({ text: 'hi', extra: true })).toEqual([['input_invalid', 'trigger.body.extra']]);
    expect(at({ text: 'hi', 'a/b': 'nope' })).toEqual([['input_invalid', 'trigger.body.a/b']]);
    expect(at({ text: 'hi', items: [{ sku: 'x' }, {}] })).toEqual([
      ['input_invalid', 'trigger.body.items.1.sku'],
    ]);
    expect(createInputChecker().check('wf', 1, schema, {})[0]?.message).toBe(
      "must have required property 'text'",
    );
  });

  it('REQ-622: stops at the first error, so a large body that fails everywhere stays cheap', () => {
    const items = { type: 'object', properties: { items: schema.properties.items } };
    const body = { items: Array.from({ length: 500_000 }, () => 0) };
    const started = performance.now();
    expect(createInputChecker().check('wf', 1, items, body)).toHaveLength(1);
    // A few seconds, so a coverage run passes; checking all 500k items would take far longer.
    expect(performance.now() - started).toBeLessThan(2_000);
  });

  it('REQ-622: a long caller-supplied key is cut in the path', () => {
    const closed = { type: 'object', additionalProperties: false };
    const [problem] = createInputChecker().check('wf', 1, closed, { ['k'.repeat(10_000)]: 1 });
    expect(problem?.path).toBe(`trigger.body.${'k'.repeat(PATH_SEGMENT_MAX)}…`);
  });

  it('REQ-622: one workflow version keeps its compiled schema; another version compiles its own', () => {
    const checker = createInputChecker();
    const v1 = { type: 'object', required: ['a'] };
    const v2 = { type: 'object', required: ['b'] };
    expect(checker.check('wf', 1, v1, { a: 1 })).toEqual([]);
    expect(checker.check('wf', 2, v2, { a: 1 })).toHaveLength(1);
    expect(checker.check('wf', 1, v1, { a: 1 })).toEqual([]);
  });

  it('REQ-622: a stored schema that no longer compiles is a loud error, not a pass', () => {
    expect(() => createInputChecker().check('wf', 1, { type: 'array' }, {})).toThrow(
      /no longer compiles/,
    );
  });

  it('REQ-622: the cache keeps the most recently used versions within its entry bound', () => {
    const compiled: string[] = [];
    const checker = createInputChecker({ maxEntries: 2, onCompile: (k) => compiled.push(k) });
    const check = (version: number) => checker.check('wf', version, schema, { text: 'hi' });
    check(1);
    check(2);
    check(1); // a hit makes version 1 the most recent
    check(3); // evicts version 2, the least recently used
    check(1);
    expect(compiled).toEqual(['wf@1', 'wf@2', 'wf@3']);
    check(2);
    expect(compiled).toEqual(['wf@1', 'wf@2', 'wf@3', 'wf@2']);
  });

  it('REQ-622: the source budget evicts old entries, but always keeps the newest even when it alone is over', () => {
    const compiled: string[] = [];
    const checker = createInputChecker({ maxSourceChars: 1, onCompile: (k) => compiled.push(k) });
    checker.check('wf', 1, schema, { text: 'hi' });
    checker.check('wf', 1, schema, { text: 'hi' });
    expect(compiled).toEqual(['wf@1']);
    checker.check('wf', 2, schema, { text: 'hi' });
    checker.check('wf', 1, schema, { text: 'hi' });
    expect(compiled).toEqual(['wf@1', 'wf@2', 'wf@1']);
  });
});
