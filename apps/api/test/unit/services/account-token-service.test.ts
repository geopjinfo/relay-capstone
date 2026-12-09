import { createHash } from 'node:crypto';
import type { AccountTokenPurpose, AccountTokenRepository, NewAccountToken } from '@relay/db';
import { describe, expect, it } from 'vitest';
import {
  ACCOUNT_TOKEN_TTL_SECONDS,
  accountTokens,
  hashAccountToken,
} from '../../../src/services/account-token-service.js';

type Tokens = Pick<AccountTokenRepository, 'issue' | 'spend' | 'issuedSince'>;

// The contract's EmailToken (D-2090).
const EmailTokenShape = /^[A-Za-z0-9_-]{43}$/;

function fakeTokens(counts: { subject?: (s: number) => number; email?: number } = {}) {
  const issued: NewAccountToken[] = [];
  const spent: Array<{ digest: Buffer; purpose: AccountTokenPurpose }> = [];
  const repo: Tokens = {
    issue: (t) => {
      issued.push(t);
      return Promise.resolve({
        id: t.id,
        expiresAt: new Date(Date.now() + t.ttlSeconds * 1_000),
        retired: 0,
      });
    },
    spend: (digest, purpose) => {
      spent.push({ digest, purpose });
      const hit = issued.find((t) => t.tokenSha256.equals(digest) && t.purpose === purpose);
      return Promise.resolve(
        hit === undefined
          ? { ok: false, reason: 'token_invalid' }
          : { ok: true, token: { id: hit.id, purpose, subject: hit.subject, email: hit.email } },
      );
    },
    issuedSince: (_p, by, seconds) =>
      Promise.resolve('subject' in by ? (counts.subject?.(seconds) ?? 0) : (counts.email ?? 0)),
  };
  return { repo, issued, spent };
}

describe('account tokens', () => {
  it('REQ-721: a minted token is 32 random bytes and only its SHA-256 reaches the store', async () => {
    const { repo, issued } = fakeTokens();
    const minted = await accountTokens.issue(repo, {
      purpose: 'verify_email',
      subject: 'usr_1',
      email: 'a@example.com',
    });
    expect(EmailTokenShape.test(minted.token)).toBe(true);
    expect(Buffer.from(minted.token, 'base64url')).toHaveLength(32);
    expect(issued[0]?.tokenSha256).toEqual(createHash('sha256').update(minted.token).digest());
    expect(JSON.stringify(issued[0])).not.toContain(minted.token);
    expect(issued[0]?.ttlSeconds).toBe(24 * 3_600);
    expect(minted.id).toMatch(/^atk_[0-9a-f-]{36}$/);
  });

  it('REQ-723: reset tokens take the contract shape, invites keep rly_inv_, each with its own expiry', async () => {
    const { repo, issued } = fakeTokens();
    const reset = await accountTokens.issue(repo, {
      purpose: 'reset_password',
      subject: 'usr_1',
      email: 'a@example.com',
    });
    const invite = await accountTokens.issue(repo, {
      purpose: 'invite',
      subject: 'inv_1',
      email: 'a@example.com',
    });
    expect(EmailTokenShape.test(reset.token)).toBe(true);
    expect(invite.token).toMatch(/^rly_inv_[A-Za-z0-9_-]{43}$/);
    expect(issued.map((t) => t.ttlSeconds)).toEqual([
      ACCOUNT_TOKEN_TTL_SECONDS.reset_password,
      ACCOUNT_TOKEN_TTL_SECONDS.invite,
    ]);
    expect(ACCOUNT_TOKEN_TTL_SECONDS.reset_password).toBe(3_600);
    expect(ACCOUNT_TOKEN_TTL_SECONDS.invite).toBe(7 * 86_400);
  });

  it('REQ-721: a minted token spends for its purpose', async () => {
    const { repo } = fakeTokens();
    const minted = await accountTokens.issue(repo, {
      purpose: 'verify_email',
      subject: 'usr_9',
      email: 'n@example.com',
    });
    expect(await accountTokens.spend(repo, minted.token, 'verify_email')).toMatchObject({
      ok: true,
      token: { subject: 'usr_9', email: 'n@example.com' },
    });
  });

  it('REQ-721: malformed tokens are token_invalid and never reach the store', async () => {
    const { repo, spent } = fakeTokens();
    const body = 'A'.repeat(43);
    for (const [token, purpose] of [
      ['', 'verify_email'],
      [`rly_inv_${body}`, 'verify_email'],
      [body, 'invite'],
      [`${body}x`, 'reset_password'],
      [`${'A'.repeat(42)}=`, 'verify_email'],
      [`${'A'.repeat(42)}/`, 'verify_email'],
    ] as const) {
      expect(hashAccountToken(token, purpose)).toBeNull();
      expect(await accountTokens.spend(repo, token, purpose)).toEqual({
        ok: false,
        reason: 'token_invalid',
      });
    }
    expect(spent).toEqual([]);
    expect(hashAccountToken(body, 'verify_email')).toHaveLength(32);
    expect(hashAccountToken(`rly_inv_${body}`, 'invite')).toHaveLength(32);
  });

  it('REQ-721: a resend waits out the cooldown, then the hourly cap per subject and per address', async () => {
    const input = { purpose: 'verify_email', subject: 'usr_1', email: 'a@x.io' } as const;
    const policy = { cooldownSeconds: 60, perHour: 5 };
    const free = fakeTokens();
    expect(await accountTokens.mayResend(free.repo, input, policy)).toEqual({ ok: true });
    const cooling = fakeTokens({ subject: () => 1 });
    expect(await accountTokens.mayResend(cooling.repo, input, policy)).toEqual({
      ok: false,
      retryAfterSeconds: 60,
    });
    const subjectCapped = fakeTokens({ subject: (s) => (s === 60 ? 0 : 5) });
    expect(await accountTokens.mayResend(subjectCapped.repo, input, policy)).toEqual({
      ok: false,
      retryAfterSeconds: 3_600,
    });
    const inboxCapped = fakeTokens({ subject: (s) => (s === 60 ? 0 : 1), email: 5 });
    expect(await accountTokens.mayResend(inboxCapped.repo, input, policy)).toEqual({
      ok: false,
      retryAfterSeconds: 3_600,
    });
  });
});
