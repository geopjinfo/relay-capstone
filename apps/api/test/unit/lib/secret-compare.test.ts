import { describe, expect, it } from 'vitest';
import { secretEquals } from '../../../src/lib/secret-compare.js';

describe('secretEquals', () => {
  it('REQ-005: compares by value, whatever the lengths', () => {
    expect(secretEquals('whsec_expense_774', 'whsec_expense_774')).toBe(true);
    expect(secretEquals('whsec_expense_775', 'whsec_expense_774')).toBe(false);
    expect(secretEquals('', 'whsec_expense_774')).toBe(false);
    expect(secretEquals('whsec_expense_774_and_more', 'whsec_expense_774')).toBe(false);
    expect(secretEquals('é', 'é')).toBe(false);
  });
});
