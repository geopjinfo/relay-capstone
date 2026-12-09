/**
 * Plain rules the v3 account and org screens share with the api (D-2090). No Zod, so the console
 * can import them by value; `accounts.ts` and `orgs.ts` build their schemas on top.
 */

export const MIN_PASSWORD_LENGTH = 12;
// argon2 hashes any length; the cap only stops a megabyte password burning CPU (as LoginRequest).
export const MAX_PASSWORD_LENGTH = 256;

/** Why a verify or reset link was refused; each is an api error code with its own line. */
export const EMAIL_TOKEN_ERRORS = ['token_invalid', 'token_expired', 'token_used'] as const;
export type EmailTokenError = (typeof EMAIL_TOKEN_ERRORS)[number];

/** Emailed tokens are 32 random bytes, base64url without padding. */
export const EMAIL_TOKEN_PATTERN = /^[A-Za-z0-9_-]{43}$/;

// Words a slug can't take because they are, or may become, route segments.
export const RESERVED_SLUGS: ReadonlySet<string> = new Set([
  'account',
  'admin',
  'api',
  'app',
  'auth',
  'billing',
  'docs',
  'help',
  'invite',
  'invites',
  'login',
  'logout',
  'me',
  'members',
  'new',
  'operator',
  'org',
  'orgs',
  'reset',
  'settings',
  'sign-in',
  'signup',
  'slugs',
  'status',
  'usage',
  'verify',
  'workspaces',
  'www',
]);

/** Lower case letters, digits and single hyphens, 3 to 40 long, not starting or ending in one. */
export const SLUG_PATTERN = /^[a-z0-9](?:[a-z0-9]|-(?=[a-z0-9])){2,39}$/;

export function isSlug(value: string): boolean {
  return SLUG_PATTERN.test(value) && !RESERVED_SLUGS.has(value);
}

/** What a slug gets before the api is asked; only `taken` needs the server. */
export function localSlugProblem(slug: string): 'reserved' | 'invalid' | null {
  if (isSlug(slug)) return null;
  return SLUG_PATTERN.test(slug) ? 'reserved' : 'invalid';
}

/**
 * A slug suggested from a name, for the create dialogs to pre-fill, or null when the name gives
 * no valid one (too short, reserved, or no Latin letters or digits) and the user must type it.
 */
export function slugify(name: string): string | null {
  const slug = name
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40)
    .replace(/-+$/, '');
  return isSlug(slug) ? slug : null;
}

export type UsageLevel = 'ok' | 'warning' | 'over';

/**
 * Warn at 80% of a limit and stop at 100%; no limit (null) is always `ok`. A limit of 0 allows
 * nothing, so it is already reached. Negative use counts as none.
 */
export function usageLevel(used: number, limit: number | null): UsageLevel {
  if (limit === null) return 'ok';
  const use = Math.max(0, used);
  if (use >= limit) return 'over';
  return use * 5 >= limit * 4 ? 'warning' : 'ok';
}
