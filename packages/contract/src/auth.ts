import { z } from 'zod';
import { Timestamp } from './common.js';
import { WorkspaceRole } from './roles.js';

/**
 * The session cookie (REQ-211). `__Host-` makes the browser refuse it unless it is Secure, has
 * `Path=/` and no Domain, so a sibling subdomain can't set or read it.
 */
export const SESSION_COOKIE = '__Host-relay_session';

/**
 * The header a cookie-authenticated unsafe request must carry (REQ-217). A cross-site form or
 * image can't add a header, and a cross-site fetch that adds one needs a CORS preflight the api
 * never grants, so the header proves the request came from the console's own origin.
 */
export const CSRF_HEADER = 'x-relay-csrf';
/** Multi mode: the workspace a signed-in request acts in, checked against membership (REQ-710). */
export const WORKSPACE_HEADER = 'x-relay-workspace';

/** `POST /auth/login` (REQ-211): local login, with TOTP required. */
export const LoginRequest = z.strictObject({
  email: z.string().trim().min(3).max(254),
  // argon2 hashes any length, but a megabyte password is only a way to burn CPU.
  password: z.string().min(1).max(256),
  // Left out only by the hosted trial's demo account (REQ-652); any other account is refused.
  code: z
    .string()
    .regex(/^[0-9]{6}$/, 'must be the 6-digit code')
    .optional(),
});
export type LoginRequest = z.infer<typeof LoginRequest>;

export const SessionUser = z.strictObject({
  id: z.string(),
  email: z.string(),
  display_name: z.string().nullable(),
});
export type SessionUser = z.infer<typeof SessionUser>;

/** The signed-in session: who, how, and when it ends at the latest. */
export const SessionView = z.strictObject({
  user: SessionUser,
  method: z.enum(['local', 'oidc']),
  created_at: Timestamp,
  expires_at: Timestamp,
  idle_timeout_seconds: z.number().int().positive(),
  /**
   * The member's role in the workspace this api serves, read when the session is answered
   * (REQ-359). The console picks its default view from it; access is still checked on every
   * request. Absent for someone signed in who isn't a member.
   */
  workspace_role: WorkspaceRole.optional(),
});
export type SessionView = z.infer<typeof SessionView>;

/** `GET /auth/methods` (REQ-211): which ways of signing in this api offers, for the console. */
export const AuthMethods = z.strictObject({
  local: z.boolean(),
  oidc: z.boolean(),
  // SAML sign-in (REQ-737), install-wide; present only when it is on.
  saml: z.literal(true).optional(),
  // The hosted trial's demo account, which signs in without a code (REQ-652); absent elsewhere.
  demo_account: z.strictObject({ email: z.string() }).optional(),
});
export type AuthMethods = z.infer<typeof AuthMethods>;

/**
 * Why an OIDC, Google or GitHub sign-in sent the browser back to the console, as its `error`
 * parameter (REQ-211, REQ-722). The console shows one line for each. `link_required`: the email can't
 * link on its own (TOTP is on, the Relay email isn't verified, or the provider doesn't vouch for
 * the address), so the person signs in as before and links from the account page; `identity_taken`: the provider account is linked to someone else, or this account
 * already has another one at that provider; `reauth_required`: linking needs a sign-in within the
 * last 10 minutes; `terms_outdated`: the terms changed while the sign-up page was open;
 * `signup_refused`: a provider sign-up the abuse checks refused, or whose provider doesn't vouch
 * for the address (REQ-720, REQ-724).
 */
export type SignInError =
  | 'sso_unavailable'
  | 'sso_failed'
  | 'no_account'
  | 'mfa_required'
  | 'totp_enrolment_required'
  | 'link_required'
  | 'identity_taken'
  | 'reauth_required'
  // An org's own provider (REQ-736): no org has single sign-on for the email's domain.
  | 'sso_not_configured'
  // Its org enforces its own provider for the email, so the install-wide one refuses it.
  | 'sso_required'
  | 'terms_outdated'
  | 'signup_refused';
