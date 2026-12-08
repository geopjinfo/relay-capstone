import { describe, expect, it } from 'vitest';
import { textAt } from '../../../src/services/approval-preview-service.js';

describe('textAt', () => {
  it('REQ-439: walks keys and array indexes, and only a string names someone', () => {
    const input = { a: { b: ['x@example.com', 7] }, n: 3, s: 'top@example.com' };
    expect(textAt(input, 's')).toBe('top@example.com');
    expect(textAt(input, 'a.b.0')).toBe('x@example.com');
    expect(textAt(input, 'a.b.1')).toBeNull();
    expect(textAt(input, 'a.b.first')).toBeNull();
    expect(textAt(input, 'a.b.5')).toBeNull();
    expect(textAt(input, 'n')).toBeNull();
    expect(textAt(input, 'n.deeper')).toBeNull();
    expect(textAt(input, 'missing')).toBeNull();
    // Inherited properties are not keys of the input.
    expect(textAt(input, 'toString')).toBeNull();
    expect(textAt(input, 'a')).toBeNull();
  });
});
