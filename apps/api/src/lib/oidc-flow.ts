import { z } from 'zod';
import { cookieFrom } from './session-token.js';

// The OIDC sign-in's in-flight state (REQ-211 part two, D-289): the state, nonce seed, PKCE
// verifier and requested max_age travel in a short-lived `__Host-` cookie from start to callback,
// so any api instance can finish a sign-in another started, with no table to clean up. The
// callback's `state` must equal the cookie's, which is what stops a forged callback (login
// CSRF): a cross-site page can't read or set a `__Host-` cookie.

export const OIDC_FLOW_COOKIE = '__Host-relay_oidc';
/** Long enough to sign in at the provider, short enough that a stale tab can't finish. */
export const OIDC_FLOW_SECONDS = 600;

export interface OidcFlow {
  readonly state: string;
  readonly nonceSeed: string;
  readonly codeVerifier: string;
  readonly maxAgeSeconds: number;
}

const randomPart = z.string().regex(/^[A-Za-z0-9_-]{43}$/);
const flowValue = z.tuple([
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
]);

/** The Set-Cookie value for a new flow, stamped with the time it started. */
export function flowCookie(flow: OidcFlow, nowMs: number): string {
  const issued = String(Math.floor(nowMs / 1_000));
  const value = `${flow.state}.${flow.nonceSeed}.${flow.codeVerifier}.${String(flow.maxAgeSeconds)}.${issued}`;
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
  const parsed = flowValue.safeParse(cookieFrom(cookieHeader, OIDC_FLOW_COOKIE)?.split('.'));
  if (!parsed.success) return null;
  const [state, nonceSeed, codeVerifier, maxAgeSeconds, issued] = parsed.data;
  const age = nowMs / 1_000 - issued;
  // Written so a NaN age fails too; a minute of clock skew either way is allowed.
  if (!(age >= -60 && age <= OIDC_FLOW_SECONDS)) return null;
  return { state, nonceSeed, codeVerifier, maxAgeSeconds };
}

/** An org's own provider (REQ-736): the same flow, in its own cookie, with the org it began for. */
export const SSO_FLOW_COOKIE = '__Host-relay_sso';
const orgIdPart = z.string().regex(/^org_[A-Za-z0-9_-]{1,100}$/);

export function ssoFlowCookie(orgId: string, flow: OidcFlow, nowMs: number): string {
  const value = flowCookie(flow, nowMs).slice(OIDC_FLOW_COOKIE.length + 1);
  return `${SSO_FLOW_COOKIE}=${orgId}.${value}`;
}

export function clearedSsoFlowCookie(): string {
  return `${SSO_FLOW_COOKIE}=; Path=/; Max-Age=0; Secure; HttpOnly; SameSite=Lax`;
}

/** The org and flow an SSO cookie carries, checked as flowFrom checks the OIDC one. */
export function ssoFlowFrom(
  cookieHeader: string | undefined,
  nowMs: number,
  name: string = SSO_FLOW_COOKIE,
): { readonly orgId: string; readonly flow: OidcFlow } | null {
  const raw = cookieFrom(cookieHeader, name);
  const dot = raw?.indexOf('.') ?? -1;
  if (raw === null || dot === -1) return null;
  const orgId = orgIdPart.safeParse(raw.slice(0, dot));
  if (!orgId.success) return null;
  const flow = flowFrom(`${OIDC_FLOW_COOKIE}=${raw.slice(dot + 1)}`, nowMs);
  return flow === null ? null : { orgId: orgId.data, flow };
}

/**
 * SAML sign-in (REQ-737): the same flow in its own cookie. The IdP returns by a cross-site form
 * POST, which a SameSite=Lax cookie would miss, so this one is SameSite=None; the RelayState and
 * the assertion's InResponseTo must both match it, which a cross-site page can't arrange.
 */
export const SAML_FLOW_COOKIE = '__Host-relay_saml';

export function samlFlowCookie(flow: OidcFlow, nowMs: number): string {
  const value = flowCookie(flow, nowMs)
    .slice(OIDC_FLOW_COOKIE.length + 1)
    .replace('SameSite=Lax', 'SameSite=None');
  return `${SAML_FLOW_COOKIE}=${value}`;
}

export function clearedSamlFlowCookie(): string {
  return `${SAML_FLOW_COOKIE}=; Path=/; Max-Age=0; Secure; HttpOnly; SameSite=None`;
}

export function samlFlowFrom(cookieHeader: string | undefined, nowMs: number): OidcFlow | null {
  const raw = cookieFrom(cookieHeader, SAML_FLOW_COOKIE);
  return raw === null ? null : flowFrom(`${OIDC_FLOW_COOKIE}=${raw}`, nowMs);
}

/**
 * An org's SAML IdP (REQ-737 part two): the SSO cookie's value, SameSite=None for the IdP's
 * cross-site POST as SAML_FLOW_COOKIE is, under its own name so an OIDC flow never reads it.
 */
export const ORG_SAML_FLOW_COOKIE = '__Host-relay_sso_saml';

export function orgSamlFlowCookie(orgId: string, flow: OidcFlow, nowMs: number): string {
  const value = ssoFlowCookie(orgId, flow, nowMs)
    .slice(SSO_FLOW_COOKIE.length + 1)
    .replace('SameSite=Lax', 'SameSite=None');
  return `${ORG_SAML_FLOW_COOKIE}=${value}`;
}

export function clearedOrgSamlFlowCookie(): string {
  return `${ORG_SAML_FLOW_COOKIE}=; Path=/; Max-Age=0; Secure; HttpOnly; SameSite=None`;
}

export function orgSamlFlowFrom(
  cookieHeader: string | undefined,
  nowMs: number,
): { readonly orgId: string; readonly flow: OidcFlow } | null {
  return ssoFlowFrom(cookieHeader, nowMs, ORG_SAML_FLOW_COOKIE);
}
