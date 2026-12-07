import { createHash, randomBytes } from 'node:crypto';
import { z } from 'zod';
import { cookieFrom } from './session-token.js';

// An OAuth2 connection consent in flight (REQ-466 part two, D-1345), kept like sign-in's (D-289):
// the state, PKCE verifier, connection name and version travel in a short-lived `__Host-` cookie
// from start to callback, so any api instance can finish what another started, with no table to
// clean up. The callback's `state` must equal the cookie's, so a cross-site page can't plant a
// code from its own account on this connection.

export const CONSENT_FLOW_COOKIE = '__Host-relay_oauth_consent';
/** Long enough to consent at the provider, short enough that a stale tab can't finish. */
export const CONSENT_FLOW_SECONDS = 600;

export interface ConsentFlow {
  readonly state: string;
  readonly codeVerifier: string;
  readonly name: string;
  readonly version: number;
}

const randomPart = z.string().regex(/^[A-Za-z0-9_-]{43}$/);
const flowValue = z.tuple([
  randomPart,
  randomPart,
  z.string().regex(/^[A-Za-z][A-Za-z0-9_]{0,63}$/),
  z
    .string()
    .regex(/^[1-9][0-9]{0,8}$/)
    .transform(Number),
  z
    .string()
    .regex(/^[0-9]{10}$/)
    .transform(Number),
]);

const random43 = () => randomBytes(32).toString('base64url');

/** A new flow for one connection version: random state and a PKCE verifier (RFC 7636). */
export function newConsentFlow(name: string, version: number): ConsentFlow {
  return { state: random43(), codeVerifier: random43(), name, version };
}

/** The S256 challenge the provider gets in place of the verifier. */
export function codeChallenge(verifier: string): string {
  return createHash('sha256').update(verifier, 'ascii').digest('base64url');
}

export function consentFlowCookie(flow: ConsentFlow, nowMs: number): string {
  const issued = String(Math.floor(nowMs / 1_000));
  const value = `${flow.state}.${flow.codeVerifier}.${flow.name}.${String(flow.version)}.${issued}`;
  return `${CONSENT_FLOW_COOKIE}=${value}; Path=/; Max-Age=${String(CONSENT_FLOW_SECONDS)}; Secure; HttpOnly; SameSite=Lax`;
}

export function clearedConsentFlowCookie(): string {
  return `${CONSENT_FLOW_COOKIE}=; Path=/; Max-Age=0; Secure; HttpOnly; SameSite=Lax`;
}

/**
 * The flow a Cookie header carries, or null when it is missing, doubled, malformed or older
 * than CONSENT_FLOW_SECONDS. The age is checked here too, since a browser's Max-Age is advice.
 */
export function consentFlowFrom(
  cookieHeader: string | undefined,
  nowMs: number,
): ConsentFlow | null {
  const parsed = flowValue.safeParse(cookieFrom(cookieHeader, CONSENT_FLOW_COOKIE)?.split('.'));
  if (!parsed.success) return null;
  const [state, codeVerifier, name, version, issued] = parsed.data;
  const age = nowMs / 1_000 - issued;
  // Written so a NaN age fails too; a minute of clock skew either way is allowed.
  if (!(age >= -60 && age <= CONSENT_FLOW_SECONDS)) return null;
  return { state, codeVerifier, name, version };
}
