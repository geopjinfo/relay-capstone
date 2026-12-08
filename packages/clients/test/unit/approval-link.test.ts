import { describe, expect, it } from 'vitest';
import {
  APPROVAL_LINK_MAX_SECONDS,
  signApprovalLink,
  verifyApprovalLink,
  type ApprovalLinkClaims,
} from '../../src/approval-link.js';

const secret = 'link-secret-0123456789abcdef0123456789';
const now = 1_800_000_000;
const claims: ApprovalLinkClaims = {
  runId: 'run_1',
  nodeId: 'gate',
  stepSeq: 3,
  decision: 'approve',
  email: 'Ann@Example.com',
  expiresAt: now + 3_600,
};

describe('approval links', () => {
  it('REQ-464: a signed link verifies to its claims, with the address lowercased', () => {
    const token = signApprovalLink(secret, claims);
    expect(verifyApprovalLink(secret, token, now)).toEqual({
      ok: true,
      claims: { ...claims, email: 'ann@example.com' },
    });
  });

  it('REQ-464: another secret, an edited body or a cut token is refused', () => {
    const token = signApprovalLink(secret, claims);
    expect(verifyApprovalLink(`${secret}x`, token, now)).toEqual({
      ok: false,
      reason: 'signature',
    });
    const [body, sig] = token.split('.');
    const edited = Buffer.from(
      Buffer.from(body ?? '', 'base64url')
        .toString()
        .replace('approve', 'reject'),
    ).toString('base64url');
    expect(verifyApprovalLink(secret, `${edited}.${sig ?? ''}`, now)).toEqual({
      ok: false,
      reason: 'signature',
    });
    expect(verifyApprovalLink(secret, body ?? '', now)).toEqual({ ok: false, reason: 'malformed' });
    expect(verifyApprovalLink(secret, 'x'.repeat(3_000), now).ok).toBe(false);
  });

  it('REQ-464: a link past its expiry, or one claiming more than seven days, is refused', () => {
    const token = signApprovalLink(secret, claims);
    expect(verifyApprovalLink(secret, token, claims.expiresAt)).toEqual({
      ok: false,
      reason: 'expired',
    });
    const far = signApprovalLink(secret, {
      ...claims,
      expiresAt: now + APPROVAL_LINK_MAX_SECONDS + 1,
    });
    expect(verifyApprovalLink(secret, far, now)).toEqual({ ok: false, reason: 'malformed' });
  });
});
