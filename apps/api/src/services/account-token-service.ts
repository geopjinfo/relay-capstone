import { createHash, randomBytes, randomUUID } from 'node:crypto';
import type { AccountTokenPurpose, AccountTokenRepository, SpendOutcome } from '@relay/db';

/**
 * Verify and reset tokens are the bare 43 characters the contract's EmailToken takes (D-2090);
 * invites keep v2's `rly_inv_`. The purpose is checked against the row, not the text.
 */
const PREFIX: Readonly<Record<AccountTokenPurpose, string>> = {
  verify_email: '',
  reset_password: '',
  invite: 'rly_inv_',
};

/** D-2050: 24 h to verify (REQ-721), 1 h to reset, 7 days for an invite (REQ-732). */
export const ACCOUNT_TOKEN_TTL_SECONDS: Readonly<Record<AccountTokenPurpose, number>> = {
  verify_email: 24 * 3_600,
  reset_password: 3_600,
  invite: 7 * 86_400,
};

/** How often one person or one address can be sent a new link (REQ-721). */
export interface ResendPolicy {
  /** Seconds after a send before the same subject can be sent another. */
  readonly cooldownSeconds: number;
  /** At most this many per subject, and separately per address, in an hour. */
  readonly perHour: number;
}

export const DEFAULT_RESEND_POLICY: ResendPolicy = { cooldownSeconds: 60, perHour: 5 };

// 32 random bytes are 43 base64url characters.
const BODY = /^[A-Za-z0-9_-]{43}$/;

export interface MintedAccountToken {
  /** The raw token: goes in the email link and nowhere else. */
  readonly token: string;
  readonly id: string;
  readonly expiresAt: Date;
}

export type ResendVerdict =
  { readonly ok: true } | { readonly ok: false; readonly retryAfterSeconds: number };

type Tokens = Pick<AccountTokenRepository, 'issue' | 'spend' | 'issuedSince'>;

/** SHA-256 of a well-formed token of this purpose; null for anything else, so junk never hits the database. */
export function hashAccountToken(token: string, purpose: AccountTokenPurpose): Buffer | null {
  const prefix = PREFIX[purpose];
  if (!token.startsWith(prefix) || !BODY.test(token.slice(prefix.length))) return null;
  return createHash('sha256').update(token, 'utf8').digest();
}

/**
 * Hashed single-use tokens for verify, reset and invite links (REQ-721, REQ-723, REQ-732,
 * D-2050). Each call takes the repository from the caller's unit of work, so a sign-up can create
 * the user, issue the token and queue the email in one transaction.
 */
export const accountTokens = {
  async issue(
    tokens: Tokens,
    input: {
      readonly purpose: AccountTokenPurpose;
      readonly subject: string;
      readonly email: string;
      readonly ttlSeconds?: number;
    },
  ): Promise<MintedAccountToken> {
    const token = `${PREFIX[input.purpose]}${randomBytes(32).toString('base64url')}`;
    const digest = hashAccountToken(token, input.purpose);
    if (digest === null) throw new Error('minted an account token that does not parse');
    const issued = await tokens.issue({
      id: `atk_${randomUUID()}`,
      purpose: input.purpose,
      tokenSha256: digest,
      subject: input.subject,
      email: input.email,
      ttlSeconds: input.ttlSeconds ?? ACCOUNT_TOKEN_TTL_SECONDS[input.purpose],
    });
    return { token, id: issued.id, expiresAt: issued.expiresAt };
  },

  /** The token's subject and address once spent, or the contract's reason it wasn't. */
  async spend(tokens: Tokens, token: string, purpose: AccountTokenPurpose): Promise<SpendOutcome> {
    const digest = hashAccountToken(token, purpose);
    return digest === null ? { ok: false, reason: 'token_invalid' } : tokens.spend(digest, purpose);
  },

  /**
   * Whether another link may go to this subject and address now. Counting both stops one inbox
   * being flooded through many sign-ups as well as one account asking again and again.
   */
  async mayResend(
    tokens: Tokens,
    input: {
      readonly purpose: AccountTokenPurpose;
      readonly subject: string;
      readonly email: string;
    },
    policy: ResendPolicy = DEFAULT_RESEND_POLICY,
  ): Promise<ResendVerdict> {
    const { purpose, subject, email } = input;
    if ((await tokens.issuedSince(purpose, { subject }, policy.cooldownSeconds)) > 0)
      return { ok: false, retryAfterSeconds: policy.cooldownSeconds };
    // One after the other: inside a transaction both run on the same connection anyway.
    const bySubject = await tokens.issuedSince(purpose, { subject }, 3_600);
    const byEmail = await tokens.issuedSince(purpose, { email }, 3_600);
    if (bySubject >= policy.perHour || byEmail >= policy.perHour)
      return { ok: false, retryAfterSeconds: 3_600 };
    return { ok: true };
  },
};
