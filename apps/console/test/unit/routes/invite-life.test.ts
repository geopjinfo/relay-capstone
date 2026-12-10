import { describe, expect, it } from 'vitest';
import { inviteLife } from '../../../src/routes/org/org-members-page.js';

const invite = { created_at: '2026-12-01T00:00:00.000Z', expires_at: '2026-12-08T00:00:00.000Z' };
const WEEK = 7 * 24 * 60 * 60 * 1000;

describe('invite life meter', () => {
  it('REQ-732: the meter drains from the whole week to nothing and never past either end', () => {
    expect(inviteLife(invite, Date.parse(invite.created_at))).toEqual({ total: WEEK, left: WEEK });
    expect(inviteLife(invite, Date.parse('2026-12-07T00:00:00.000Z')).left).toBe(WEEK / 7);
    expect(inviteLife(invite, Date.parse('2026-12-09T00:00:00.000Z')).left).toBe(0);
    expect(inviteLife(invite, Date.parse('2026-11-30T00:00:00.000Z')).left).toBe(WEEK);
  });
});
