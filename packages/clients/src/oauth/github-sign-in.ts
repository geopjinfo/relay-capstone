import { UpstreamError } from '@relay/engine';
import type { Dispatcher } from 'undici';
import { exchange } from '../http/exchange.js';

/**
 * Sign in with GitHub (REQ-722, D-2134). GitHub's OAuth apps aren't OpenID Connect, so there is
 * no ID token: the account is GitHub's numeric user id, read with the access token, and its
 * email is the primary one only when GitHub says it is verified. Authorization code flow with
 * state and PKCE (S256). The access token is used for these two reads and dropped.
 */
export interface GitHubSignInSettings {
  readonly clientId: string;
  readonly clientSecret: string;
  /** The api's own callback, exactly as registered on the OAuth app. */
  readonly redirectUrl: string;
  readonly timeoutMs: number;
  readonly dispatcher?: Dispatcher | undefined;
  /** Tests point these at a mock; production uses github.com. */
  readonly webOrigin?: string;
  readonly apiOrigin?: string;
}

export interface GitHubAccount {
  /** GitHub's numeric user id as text: stable, unlike the login, which can be renamed. */
  readonly subject: string;
  readonly login: string;
  readonly name: string | null;
  /** The primary email, only when GitHub marks it verified; otherwise null. */
  readonly verifiedEmail: string | null;
}

/** GitHub refused the code or answered in a shape this client doesn't trust. */
export class GitHubSignInRefusedError extends Error {
  override readonly name = 'GitHubSignInRefusedError';
}

export const GITHUB_ISSUER = 'https://github.com';
const WEB = 'https://github.com';
const API = 'https://api.github.com';
// read:user for the id and name, user:email for the verified-email list; nothing that writes.
const SCOPE = 'read:user user:email';
const ANSWER_MAX = 64 * 1024;

const isRecord = (v: unknown): v is Readonly<Record<string, unknown>> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

export function githubAuthorizeUrl(
  s: GitHubSignInSettings,
  flow: { readonly state: string; readonly codeChallenge: string },
): URL {
  const url = new URL('/login/oauth/authorize', s.webOrigin ?? WEB);
  url.search = new URLSearchParams({
    client_id: s.clientId,
    redirect_uri: s.redirectUrl,
    scope: SCOPE,
    state: flow.state,
    code_challenge: flow.codeChallenge,
    code_challenge_method: 'S256',
    // Never offer to sign up for GitHub mid-flow; the person comes back with an account or not.
    allow_signup: 'false',
  }).toString();
  return url;
}

/**
 * Exchanges the callback's code and reads the account. Throws GitHubSignInRefusedError for a
 * refused code or an answer it can't use, and UpstreamError when GitHub can't be reached.
 */
export async function githubFinish(
  s: GitHubSignInSettings,
  code: string,
  codeVerifier: string,
  signal: AbortSignal,
): Promise<GitHubAccount> {
  const opts = {
    timeoutMs: s.timeoutMs,
    maxResponseBytes: ANSWER_MAX,
    signal,
    dispatcher: s.dispatcher,
  };
  const tokenRes = await exchange(
    {
      method: 'POST',
      url: new URL('/login/oauth/access_token', s.webOrigin ?? WEB).href,
      headers: { accept: 'application/json' },
      form: {
        client_id: s.clientId,
        client_secret: s.clientSecret,
        code,
        redirect_uri: s.redirectUrl,
        code_verifier: codeVerifier,
      },
    },
    opts,
  );
  unreachableOn(tokenRes.status, 'token');
  // GitHub answers a refused code with 200 and an `error` field.
  const token = isRecord(tokenRes.body) ? tokenRes.body['access_token'] : undefined;
  if (tokenRes.status !== 200 || typeof token !== 'string' || !/^[\x21-\x7e]{1,255}$/.test(token)) {
    const error = isRecord(tokenRes.body) ? tokenRes.body['error'] : undefined;
    throw new GitHubSignInRefusedError(
      `token exchange refused${typeof error === 'string' ? ` (${error.replace(/[^a-z_]/g, '').slice(0, 60)})` : ''}`,
    );
  }
  const headers = {
    accept: 'application/vnd.github+json',
    authorization: `Bearer ${token}`,
    'user-agent': 'relay-sign-in',
    'x-github-api-version': '2022-11-28',
  };
  const api = s.apiOrigin ?? API;
  const userRes = await exchange({ method: 'GET', url: `${api}/user`, headers }, opts);
  unreachableOn(userRes.status, 'user');
  const user = userRes.body;
  if (
    userRes.status !== 200 ||
    !isRecord(user) ||
    typeof user['id'] !== 'number' ||
    !Number.isSafeInteger(user['id']) ||
    typeof user['login'] !== 'string'
  ) {
    throw new GitHubSignInRefusedError(`user read answered ${String(userRes.status)}`);
  }
  const emailsRes = await exchange({ method: 'GET', url: `${api}/user/emails`, headers }, opts);
  unreachableOn(emailsRes.status, 'emails');
  if (emailsRes.status !== 200 || !Array.isArray(emailsRes.body)) {
    throw new GitHubSignInRefusedError(`email read answered ${String(emailsRes.status)}`);
  }
  const primary = emailsRes.body.find(
    (e): e is Readonly<Record<string, unknown>> =>
      isRecord(e) && e['primary'] === true && e['verified'] === true,
  );
  const email = primary?.['email'];
  return {
    subject: String(user['id']),
    login: user['login'].slice(0, 100),
    name:
      typeof user['name'] === 'string' && user['name'] !== '' ? user['name'].slice(0, 120) : null,
    verifiedEmail: typeof email === 'string' && email.length <= 254 ? email.toLowerCase() : null,
  };
}

function unreachableOn(status: number, what: string): void {
  if (status >= 500 || status === 429) {
    throw new UpstreamError(
      'upstream_http',
      'transient',
      `GitHub ${what} call answered ${String(status)}`,
      { status },
    );
  }
}
