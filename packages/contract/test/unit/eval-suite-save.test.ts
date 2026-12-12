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
  ['no expected field', withCase({ expected: {} })],
  ['21 expected fields', withCase({ expected: many(21) })],
  ['an object expected value', withCase({ expected: { a: {} } })],
  ['an extra case key', withCase({ note: 'x' })],
];
const paths = (r: { error?: { issues: { path: PropertyKey[] }[] } | undefined }) =>
  (r.error?.issues ?? []).map((i) => i.path.map(String).join('.')).sort();

describe('the console save check (D-2976)', () => {
  it.each(bodies)('REQ-283: agrees with EvalSuiteSave on %s', (_, body) => {
    const api = EvalSuiteSave.safeParse(body);
    const check = EvalSuiteSaveCheck.safeParse(body);
    expect(check.success).toBe(api.success);
    expect(paths(check)).toEqual(paths(api));
  });

  it('REQ-283: one case checks as EvalCase does', () => {
    for (const c of [one, { ...one, id: '' }, { ...one, expected: {} }]) {
      expect(EvalCaseCheck.safeParse(c).success).toBe(EvalCase.safeParse(c).success);
    }
  });
});
