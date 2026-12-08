import { describe, expect, it } from 'vitest';
import { caseIssues, type NewEvalSuite } from '../../../src/services/eval-suite-service.js';

// REQ-283 part one: a case may only expect what the output_schema can produce.

const suite = (
  outputSchema: Record<string, unknown>,
  expected: NewEvalSuite['cases'][number]['expected'],
): NewEvalSuite => ({
  prompt: 'p',
  outputSchema,
  model: null,
  cases: [{ id: 'a', input: {}, expected }],
});

describe('eval suite case checks (REQ-283)', () => {
  it('REQ-283: an expected field the schema declares, inside its enum, passes', () => {
    const schema = {
      type: 'object',
      properties: {
        tier: { enum: [1, 2, 3] },
        label: { type: 'string', enum: ['a', 'b', null] },
        note: { type: 'string' },
      },
    };
    expect(caseIssues(suite(schema, { tier: 2, label: null, note: 'anything' }))).toEqual([]);
  });

  it('REQ-283: an undeclared field, a value outside the enum, or a schema with no properties is refused', () => {
    const schema = { type: 'object', properties: { tier: { enum: [1, 2, 3] } } };
    expect(caseIssues(suite(schema, { tier: '2', extra: true }))).toEqual([
      expect.objectContaining({ code: 'invalid_eval_case', path: 'cases.0.expected.tier' }),
      expect.objectContaining({ code: 'invalid_eval_case', path: 'cases.0.expected.extra' }),
    ]);
    expect(caseIssues(suite({ type: 'object' }, { tier: 1 }))).toHaveLength(1);
    // An inherited name is not a declared property.
    expect(caseIssues(suite({ type: 'object', properties: {} }, { toString: 'x' }))).toHaveLength(
      1,
    );
  });
});
