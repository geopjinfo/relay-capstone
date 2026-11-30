import { describe, expect, it } from 'vitest';
import { createInputChecker, INPUT_ERROR_LIMIT } from '../../../src/lib/input-check.js';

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

  it('REQ-622: names each failing field as trigger.body.<path>, a missing one by its own name', () => {
    const problems = createInputChecker().check('wf', 1, schema, {
      'a/b': 'nope',
      items: [{ sku: 'x' }, {}],
      extra: true,
    });
    expect(problems.map((p) => [p.code, p.path])).toEqual([
      ['input_invalid', 'trigger.body.text'],
      ['input_invalid', 'trigger.body.extra'],
      ['input_invalid', 'trigger.body.a/b'],
      ['input_invalid', 'trigger.body.items.1.sku'],
    ]);
    expect(problems[0]?.message).toBe("must have required property 'text'");
  });

  it('REQ-622: lists at most INPUT_ERROR_LIMIT problems', () => {
    const props = Object.fromEntries(
      Array.from({ length: 30 }, (_, i) => [`f${String(i)}`, { type: 'string' }]),
    );
    const wide = { type: 'object', properties: props, required: Object.keys(props) };
    expect(createInputChecker().check('wf', 1, wide, {})).toHaveLength(INPUT_ERROR_LIMIT);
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
