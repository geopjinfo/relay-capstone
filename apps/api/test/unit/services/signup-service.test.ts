import { isSlug } from '@relay/contract';
import { describe, expect, it } from 'vitest';
import { personalOrgSlug } from '../../../src/services/signup-service.js';

describe('personal org slugs (REQ-720)', () => {
  it('REQ-720: a personal org slug comes from the name, else the email, with a random tail', () => {
    expect(personalOrgSlug('Ada Lovelace', 'ada@example.com')).toMatch(
      /^ada-lovelace-[0-9a-f]{5}$/,
    );
    expect(personalOrgSlug('李', 'grace.hopper@example.com')).toMatch(/^grace-hopper-[0-9a-f]{5}$/);
    expect(personalOrgSlug('李', '李@example.com')).toMatch(/^org-[0-9a-f]{5}$/);
    const long = personalOrgSlug('a'.repeat(60), 'x@example.com');
    expect(isSlug(long)).toBe(true);
    expect(long.length).toBeLessThanOrEqual(40);
    expect(personalOrgSlug('Ada', 'a@example.com')).not.toBe(
      personalOrgSlug('Ada', 'a@example.com'),
    );
  });
});
