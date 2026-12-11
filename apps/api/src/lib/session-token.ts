import { createHash } from 'node:crypto';
import { newToken } from './tokens.js';
import { RUN_EVENT_SESSION_HEADER, SESSION_COOKIE, type WorkspaceRole } from '@relay/contract';

// Session tokens (REQ-211, D-288): 32 random bytes, base64url, so 43 characters. Only the
// SHA-256 is stored; a stolen database row can't be turned back into a cookie.

const TOKEN_BYTES = 32;
const TOKEN_SHAPE = /^[A-Za-z0-9_-]{43}$/;

export interface MintedSession {
  readonly token: string;
  readonly tokenSha256: Buffer;
}

export function mintSessionToken(): MintedSession {
  const token = newToken(TOKEN_BYTES);
  return { token, tokenSha256: hashSessionToken(token) };
}

export function hashSessionToken(token: string): Buffer {
  return createHash('sha256').update(token, 'utf8').digest();
}

/** The feed identifier derives from the random session row ID, independently of the cookie. */
export function runEventSessionId(sessionId: string): string {
  return createHash('sha256').update('relay-run-events:').update(sessionId).digest('hex');
}

export function runEventSessionHeaders(sessionId: string): Record<string, string> {
  return { [RUN_EVENT_SESSION_HEADER]: runEventSessionId(sessionId) };
}

/**
 * One cookie's value from a Cookie header, or null. Only the exact name counts, and a header
 * naming the cookie twice is refused, since a second copy is how a sibling path or an injected
 * cookie would try to shadow the real one.
 */
export function cookieFrom(cookieHeader: string | undefined, name: string): string | null {
  if (cookieHeader === undefined || cookieHeader.length > 8_192) return null;
  let found: string | null = null;
  for (const part of cookieHeader.split(';')) {
    const eq = part.indexOf('=');
    if (eq === -1) continue;
    if (part.slice(0, eq).trim() !== name) continue;
    if (found !== null) return null;
    found = part.slice(eq + 1).trim();
  }
  return found;
}

/** The session token from a Cookie header, or null unless it has the minted shape. */
export function sessionTokenFrom(cookieHeader: string | undefined): string | null {
  const found = cookieFrom(cookieHeader, SESSION_COOKIE);
  return found !== null && TOKEN_SHAPE.test(found) ? found : null;
}

/** True when a session cookie was sent at all, well-formed or not (REQ-216's events). */
export function sessionCookieSent(cookieHeader: string | undefined): boolean {
  return cookieFrom(cookieHeader, SESSION_COOKIE) !== null;
}

/** The Set-Cookie value that stores a session for `maxAgeSeconds`. */
export function sessionCookie(token: string, maxAgeSeconds: number): string {
  return `${SESSION_COOKIE}=${token}; Path=/; Max-Age=${String(Math.max(0, Math.floor(maxAgeSeconds)))}; Secure; HttpOnly; SameSite=Lax`;
}

/** The Set-Cookie value that removes the session cookie. */
export function clearedSessionCookie(): string {
  return `${SESSION_COOKIE}=; Path=/; Max-Age=0; Secure; HttpOnly; SameSite=Lax`;
}

/** What the platform hook needs from sessions; the service implements it (REQ-211). */
export const TOTP_ENROLMENT_MESSAGE =
  'Admins and owners must enrol a Relay authenticator. Contact your operator to set up TOTP, then sign in again.';

/** The 403 for a TOTP-less account whose org is shared (REQ-725): it can fix this itself. */
export const ACCOUNT_TOTP_MESSAGE =
  'Someone else is in an org you belong to, so turn on TOTP on your account page first.';

export interface SessionVerifier {
  /** The active session with this token hash, with its user, or null. */
  find(tokenSha256: Buffer): Promise<{
    readonly sessionId: string;
    readonly userId: string;
  } | null>;
  /**
   * Checks the current workspace role before privileged access is granted. `shared_org`: a
   * multi-mode account with TOTP off whose org is shared sets it up on its account page (REQ-725).
   */
  requiresTotpEnrolment?(userId: string, role: WorkspaceRole): Promise<boolean | 'shared_org'>;
  /** Records activity; debounced and fire-and-forget, so it never fails or slows a request. */
  touch(sessionId: string): void;
  /**
   * Multi mode: remembers the workspace a signed-in request acted in, for the switcher's last
   * used (REQ-731). Fire-and-forget and debounced like `touch`, so it never fails or slows a request.
   */
  rememberWorkspace?(userId: string, workspaceId: string): void;
}
