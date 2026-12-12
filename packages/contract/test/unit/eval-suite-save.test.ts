import { describe, expect, it } from 'vitest';
import { EvalCaseCheck, EvalSuiteSaveCheck } from '../../src/eval-suite-save.js';
import { EvalCase, EvalSuiteSave } from '../../src/eval-suites.js';

const good = {
  expectedVersion: 2,
  prompt: 'Classify: {{trigger.body.subject}}',
  output_schema: { type: 'object' },
  model: null,
  cases: [{ id: 'refund', input: { subject: 'refund' }, expected: { category: 'billing' } }],
};
const one = good.cases[0];
const many = (n: number) =>
  Object.fromEntries(Array.from({ length: n }, (_, i) => [`f${String(i)}`, i]));
const withCase = (c: Record<string, unknown>) => ({ ...good, cases: [{ ...one, ...c }] });
const caseCount = (n: number) => ({
  ...good,
  cases: Array.from({ length: n }, (_, i) => ({ ...one, id: `c${String(i)}` })),
});
// '{"s":""}' is 8 bytes, so this input serialises to exactly `bytes`.
const inputOf = (bytes: number) => withCase({ input: { s: 'x'.repeat(bytes - 8) } });
const twoByte = 'é'.repeat(16 * 1024);
const parsedProto: unknown = JSON.parse('{"__proto__":1}');

const bodies: [string, unknown][] = [
  ['a valid save', good],
  ['a prompt reference', { ...good, prompt: { $prompt: 'a'.repeat(64) } }],
  ['an empty prompt', { ...good, prompt: '' }],
  ['a prompt over 32 KiB', { ...good, prompt: 'x'.repeat(32 * 1024 + 1) }],
  ['an empty model', { ...good, model: '' }],
  ['a negative version', { ...good, expectedVersion: -1 }],
  ['an array schema', { ...good, output_schema: [] }],
  ['an unknown key', { ...good, extra: 1 }],
  ['no cases', { ...good, cases: [] }],
  ['a bad case id', withCase({ id: 'Bad Id' })],
  ['a duplicate case id', { ...good, cases: [one, one] }],
  ['an input over 8 KiB', withCase({ input: { s: 'x'.repeat(8 * 1024) } })],
  ['an array input', withCase({ input: [] })],
  ['a __proto__ input key', withCase({ input: Object.fromEntries([['__proto__', 1]]) })],
  ['a parsed __proto__ schema key', { ...good, output_schema: parsedProto }],
  ['a string input', withCase({ input: 'text' })],
  ['no expected field', withCase({ expected: {} })],
  ['21 expected fields', withCase({ expected: many(21) })],
  ['an object expected value', withCase({ expected: { a: {} } })],
  ['an extra case key', withCase({ note: 'x' })],
  ['a NUL in a case input', withCase({ input: { subject: 'a\u0000b' } })],
  ['a NUL in an expected key', withCase({ expected: { 'cat\u0000': 'billing' } })],
  ['a lone surrogate in an expected value', withCase({ expected: { category: '\ud800' } })],
  ['a lone surrogate in the prompt', { ...good, prompt: 'Lone \udc00 surrogate' }],
  ['a paired surrogate', withCase({ input: { subject: '😀' } })],
  ['exactly 200 cases', caseCount(200)],
  ['201 cases', caseCount(201)],
  ['an input of exactly 8 KiB', inputOf(8 * 1024)],
  ['an input one byte over 8 KiB', inputOf(8 * 1024 + 1)],
  ['a prompt of exactly 32 KiB in two-byte characters', { ...good, prompt: twoByte }],
  ['a prompt one byte over 32 KiB', { ...good, prompt: `${twoByte}x` }],
  ['20 expected fields', withCase({ expected: many(20) })],
  ['a 64-character case id', withCase({ id: 'a'.repeat(64) })],
  ['a 65-character case id', withCase({ id: 'a'.repeat(65) })],
];
const issues = (r: {
  error?: { issues: { path: PropertyKey[]; message: string }[] } | undefined;
}) => (r.error?.issues ?? []).map((i) => `${i.path.map(String).join('.')}: ${i.message}`).sort();

describe('the console save check (D-2976)', () => {
  it.each(bodies)('REQ-283: agrees with EvalSuiteSave on %s', (_, body) => {
    const api = EvalSuiteSave.safeParse(body);
    const check = EvalSuiteSaveCheck.safeParse(body);
    expect(check.success).toBe(api.success);
    expect(issues(check)).toEqual(issues(api));
  });

  it('REQ-283: one case checks as EvalCase does', () => {
    for (const c of [one, { ...one, id: '' }, { ...one, expected: {} }]) {
      expect(EvalCaseCheck.safeParse(c).success).toBe(EvalCase.safeParse(c).success);
    }
  });
});
