import { describe, expect, it } from 'vitest';
import { parseJsonObject } from '../../../src/app/json-input.js';

describe('trigger and re-run input', () => {
  it('REQ-251: an object parses, nested values and all', () => {
    expect(parseJsonObject('{"a": [1, {"b": "c"}], "n": 9007199254740991}')).toEqual({
      ok: true,
      value: { a: [1, { b: 'c' }], n: 9_007_199_254_740_991 },
    });
  });

  it.each([
    ['not JSON', '{a}', /^Not valid JSON/],
    ['an array', '[1]', /must be a JSON object/],
    ['null', 'null', /must be a JSON object/],
    ['a string', '"x"', /must be a JSON object/],
    ['a top-level __proto__ key', '{"__proto__": {"x": 1}}', /input has a "__proto__" key/],
    ['a nested __proto__ key', '{"a": [{"__proto__": 1}]}', /input\.a\[0\] has a "__proto__"/],
    ['a number past Infinity', '{"big": 1e400}', /input\.big is too large/],
    ['an integer past 2^53', '{"id": 9007199254740993}', /input\.id is an integer too large/],
  ])('REQ-251: %s is refused with its reason', (_label, text, reason) => {
    const parsed = parseJsonObject(text);
    expect(parsed.ok).toBe(false);
    if (!parsed.ok) expect(parsed.message).toMatch(reason);
  });
});
