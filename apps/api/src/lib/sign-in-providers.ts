import { createHash, randomBytes } from 'node:crypto';
import type { SignInProvider } from '@relay/contract';
import { z } from 'zod';
import { cookieFrom } from './session-token.js';

// Sign in with Google or GitHub (REQ-722, D-2134): the shape both providers sit behind, and the
// flow cookie that carries a sign-in from start to callback. The clients are in
// adapters/sign-in-clients.ts.

export const GOOGLE_ISSUER = 'https://accounts.google.com';

/** Where the person started from, and so where the callback sends them. */
export type ProviderIntent = 'signin' | 'signup' | 'link';
export const PROVIDER_INTENTS: readonly ProviderIntent[] = ['signin', 'signup', 'link'];

export interface ProviderAccount {
  readonly issuer: string;
  readonly subject: string;
  /** Lower-cased, and only when the provider says it is verified; otherwise null. */
  readonly verifiedEmail: string | null;
  /**
   * Whether the provider still vouches for the address today, so it may link an account by
   * email. Google's `email_verified` on another domain only says it was verified once, so
   * Google links by email only for Gmail and Workspace (`hd`) addresses.
   */
  readonly emailLinkable: boolean;
  readonly name: string | null;
}

export interface ProviderFlow {
  readonly provider: SignInProvider;
  readonly intent: ProviderIntent;
  /** An org invite to accept once signed in (REQ-732); null when there is none. */
  readonly invite: string | null;
  /** The terms version the person accepted on the sign-up page (REQ-727); null otherwise. */
  readonly terms: string | null;
  readonly state: string;
  readonly nonceSeed: string;
  readonly codeVerifier: string;
  readonly maxAgeSeconds: number;
}

export interface SignInProviderClient {
  readonly name: SignInProvider;
  readonly issuer: string;
  /** The provider's authorization URL; the flow's secrets go in the cookie. */
  begin(
    flow: Pick<ProviderFlow, 'state' | 'nonceSeed' | 'codeVerifier' | 'maxAgeSeconds'>,
  ): Promise<URL>;
  finish(callbackQuery: string, flow: ProviderFlow): Promise<ProviderAccount>;
}

export const s256 = (verifier: string): string =>
  createHash('sha256').update(verifier, 'ascii').digest('base64url');

export const PROVIDER_FLOW_COOKIE = '__Host-relay_provider';
/** As long as the SSO flow's: time to sign in at the provider, not long enough to go stale. */
export const PROVIDER_FLOW_SECONDS = 600;

const random43 = (): string => randomBytes(32).toString('base64url');

export function newFlow(
  provider: SignInProvider,
  intent: ProviderIntent,
  invite: string | null,
  maxAgeSeconds: number,
  terms: string | null = null,
): ProviderFlow {
  return {
    provider,
    intent,
    invite,
    terms,
    state: random43(),
    nonceSeed: random43(),
    codeVerifier: random43(),
    maxAgeSeconds,
  };
}

const randomPart = z.string().regex(/^[A-Za-z0-9_-]{43}$/);
const flowValue = z.tuple([
  z.enum(['google', 'github']),
  z.enum(['signin', 'signup', 'link']),
  z.union([z.literal('-'), z.string().regex(/^rly_inv_[A-Za-z0-9_-]{43}$/)]),
  randomPart,
  randomPart,
  randomPart,
  z
    .string()
    .regex(/^[1-9][0-9]{0,6}$/)
    .transform(Number),
  z
    .string()
    .regex(/^[0-9]{10}$/)
    .transform(Number),
  // The terms version may hold a dot, the cookie's separator, so it travels base64url-encoded.
  z.union([z.literal('-'), z.string().regex(/^[A-Za-z0-9_-]{1,56}$/)]),
]);

/** The Set-Cookie value for a new flow, stamped with the time it started. */
export function providerFlowCookie(flow: ProviderFlow, nowMs: number): string {
  const issued = String(Math.floor(nowMs / 1_000));
  const value = [
    flow.provider,
    flow.intent,
    flow.invite ?? '-',
    flow.state,
    flow.nonceSeed,
    flow.codeVerifier,
    String(flow.maxAgeSeconds),
    issued,
    flow.terms === null ? '-' : Buffer.from(flow.terms, 'utf8').toString('base64url'),
  ].join('.');
  return `${PROVIDER_FLOW_COOKIE}=${value}; Path=/; Max-Age=${String(PROVIDER_FLOW_SECONDS)}; Secure; HttpOnly; SameSite=Lax`;
}

export function clearedProviderFlowCookie(): string {
  return `${PROVIDER_FLOW_COOKIE}=; Path=/; Max-Age=0; Secure; HttpOnly; SameSite=Lax`;
}

/** The flow a Cookie header carries, or null when it is missing, malformed or too old. */
export function providerFlowFrom(
  cookieHeader: string | undefined,
  nowMs: number,
): ProviderFlow | null {
  const parts = cookieFrom(cookieHeader, PROVIDER_FLOW_COOKIE)?.split('.');
  // A flow started before the terms segment existed carries none; it lasts 10 minutes at most.
  if (parts?.length === 8) parts.push('-');
  const parsed = flowValue.safeParse(parts);
  if (!parsed.success) return null;
  const [provider, intent, invite, state, nonceSeed, codeVerifier, maxAgeSeconds, issued, terms] =
    parsed.data;
  const age = nowMs / 1_000 - issued;
  if (!(age >= -60 && age <= PROVIDER_FLOW_SECONDS)) return null;
  return {
    provider,
    intent,
    invite: invite === '-' ? null : invite,
    terms: terms === '-' ? null : Buffer.from(terms, 'base64url').toString('utf8'),
    state,
    nonceSeed,
    codeVerifier,
    maxAgeSeconds,
  };
}
