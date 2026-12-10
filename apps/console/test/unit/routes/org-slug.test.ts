import { describe, expect, it } from 'vitest';
import { nextSlug } from '../../../src/routes/org/create-space-dialog.js';

describe('organization slug helpers', () => {
  it('REQ-730: nextSlug counts up a trailing number and stays within 40', () => {
    expect(nextSlug('acme')).toBe('acme-2');
    expect(nextSlug('acme-2')).toBe('acme-3');
    expect(nextSlug('acme-9')).toBe('acme-10');
    expect(nextSlug('acme-0')).toBe('acme-0-2');
    expect(nextSlug('a'.repeat(40))).toBe(`${'a'.repeat(38)}-2`);
    expect(nextSlug(`${'a'.repeat(37)}-99`)).toBe(`${'a'.repeat(36)}-100`);
    expect(nextSlug(`${'a'.repeat(37)}-9`)).toHaveLength(40);
  });
});
