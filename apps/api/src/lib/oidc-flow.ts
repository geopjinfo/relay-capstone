import { cookieFrom } from './session-token.js';

// The OIDC sign-in's in-flight state (REQ-211 part two, D-289): the state, nonce and PKCE
// verifier travel in a short-lived `__Host-` cookie between /auth/oidc/start and the callback,
// so any api instance can finish a sign-in another started, with no table to clean up. The
// callback's `state` must equal the cookie's, which is what stops a forged callback (login
// CSRF): a cross-site page can't read or set a `__Host-` cookie.

export const OIDC_FLOW_COOKIE = '__Host-relay_oidc';
/** Long enough to sign in at the provider, short enough that a stale tab can't finish. */
export const OIDC_FLOW_SECONDS = 600;

export interface OidcFlow {
  readonly state: string;
  readonly nonce: string;
  readonly codeVerifier: string;
}

const PART = '[A-Za-z0-9_-]{43}';
const FLOW_SHAPE = new RegExp(`^(${PART})\\.(${PART})\\.(${PART})\\.([0-9]{10})$`);

/** The Set-Cookie value for a new flow, stamped with the time it started. */
export function flowCookie(flow: OidcFlow, nowMs: number): string {
  const issued = String(Math.floor(nowMs / 1_000));
  const value = `${flow.state}.${flow.nonce}.${flow.codeVerifier}.${issued}`;
  return `${OIDC_FLOW_COOKIE}=${value}; Path=/; Max-Age=${String(OIDC_FLOW_SECONDS)}; Secure; HttpOnly; SameSite=Lax`;
}

export function clearedFlowCookie(): string {
  return `${OIDC_FLOW_COOKIE}=; Path=/; Max-Age=0; Secure; HttpOnly; SameSite=Lax`;
}

/**
 * The flow a Cookie header carries, or null when it is missing, doubled, malformed or older
 * than OIDC_FLOW_SECONDS. The age is checked here too, since a browser's Max-Age is advice.
 */
export function flowFrom(cookieHeader: string | undefined, nowMs: number): OidcFlow | null {
  const m = FLOW_SHAPE.exec(cookieFrom(cookieHeader, OIDC_FLOW_COOKIE) ?? '');
  if (m === null) return null;
  const [, state, nonce, codeVerifier, issued] = m;
  if (state === undefined || nonce === undefined || codeVerifier === undefined) return null;
  const age = nowMs / 1_000 - Number(issued);
  // Written so a NaN age fails too; a minute of clock skew either way is allowed.
  if (!(age >= -60 && age <= OIDC_FLOW_SECONDS)) return null;
  return { state, nonce, codeVerifier };
}
