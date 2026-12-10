/**
 * An invite waiting for its person to sign in (REQ-732, D-2127). The invite page's Sign in
 * link, or a provider sign-in refused with `&invite=`, leaves it here in memory; after a
 * password sign-in the shell opens the invite again instead of the home page. Memory only: the
 * token is a bearer secret, and nothing about the session is kept in page storage.
 */
const SHAPE = /^rly_inv_[A-Za-z0-9_-]{43}$/;
let pending: string | null = null;

export function rememberInvite(token: string | null): void {
  if (token !== null && SHAPE.test(token)) pending = token;
}

/** A pure read, for pages that carry the invite on (a provider's start link). */
export function pendingInvite(): string | null {
  return pending;
}

/** The invite, once, for the shell to open after sign-in. */
export function takePendingInvite(): string | null {
  const token = pending;
  pending = null;
  return token;
}
