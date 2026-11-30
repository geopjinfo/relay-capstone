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
    expect(performance.now() - started).toBeLessThan(200);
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
});
