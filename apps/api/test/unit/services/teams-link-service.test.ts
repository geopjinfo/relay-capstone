import { describe, expect, it } from 'vitest';
import { plainName } from '../../../src/services/teams-link-service.js';

describe('Teams link display names', () => {
  it('REQ-462: control and bidi characters go, so a name shows as plain text', () => {
    expect(plainName('Ana‮Lima\u0007\n  Silva')).toBe('Ana Lima Silva');
    expect(plainName('​\u0000 ')).toBe('unknown');
  });

  it('REQ-462: a long name is cut at 200 characters without splitting an emoji', () => {
    const name = `${'a'.repeat(199)}😀😀`;
    const cut = plainName(name);
    expect(Array.from(cut)).toHaveLength(200);
    expect(cut.endsWith('😀')).toBe(true);
    expect(cut).not.toContain('�');
  });
});
