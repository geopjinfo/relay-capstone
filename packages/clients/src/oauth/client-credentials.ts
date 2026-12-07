import { UpstreamError } from '@relay/engine';
import type { Dispatcher } from 'undici';
import { exchange } from '../http/exchange.js';

/** An oauth2_client_credentials connection's settings, as stored (REQ-466). */
export interface ClientCredentialsConfig {
  readonly token_url?: string;
  readonly client_id?: string;
  readonly scope?: string;
  readonly audience?: string;
  readonly client_auth?: string;
}

export interface IssuedToken {
  readonly accessToken: string;
  readonly expiresInSeconds: number;
  /** A refresh token, when the grant returns one (authorization code and rotating refresh). */
  readonly refreshToken?: string;
}

export interface TokenCallOptions {
  readonly timeoutMs: number;
  readonly signal: AbortSignal;
  readonly dispatcher?: Dispatcher | undefined;
}

/** Read at most this much of a token answer: a token is a few KiB at most. */
const TOKEN_ANSWER_MAX = 64 * 1024;
const DEFAULT_EXPIRES_IN = 3_600;
const MAX_EXPIRES_IN = 30 * 24 * 3_600;

const isRecord = (v: unknown): v is Readonly<Record<string, unknown>> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

// RFC 6749 appendix B: the client id and secret are form-encoded before the Basic header.
const formEncode = (v: string): string =>
  encodeURIComponent(v)
    .replace(/%20/g, '+')
    .replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);

/** The answer's `error` code only, printable and short: its description could echo anything. */
function errorCodeOf(body: unknown): string {
  const code = isRecord(body) ? body['error'] : undefined;
  if (typeof code !== 'string') return '';
  return code
    .replace(/[^\x20-\x7e]/g, '')
    .trim()
    .slice(0, 100);
}

/** The OAuth2 `error` code a token endpoint answered with (`invalid_grant`, ...), or null. */
export function oauthErrorOf(err: unknown): string | null {
  if (!(err instanceof UpstreamError) || !isRecord(err.body)) return null;
  const code = err.body['oauth_error'];
  return typeof code === 'string' && code !== '' ? code : null;
}

/** A value an HTTP header can carry as is: printable Latin-1, no outer whitespace. */
function headerSafe(v: string): boolean {
  for (let i = 0; i < v.length; i += 1) {
    const c = v.charCodeAt(i);
    if (c < 0x20 || c === 0x7f || c > 0xff) return false;
  }
  return v.trim() === v;
}

/**
 * Trades a client's id and secret for an access token at its token URL (RFC 6749 section 4.4).
 * Throws UpstreamError: a 5xx, 429, timeout or lost connection is transient; any other answer,
 * or a 200 without a usable bearer token, is permanent. Messages name the status and the
 * answer's `error` code, never the rest of the answer or anything sent.
 */
export function fetchClientCredentialsToken(
  config: ClientCredentialsConfig,
  clientSecret: string,
  opts: TokenCallOptions,
): Promise<IssuedToken> {
  return requestToken(config, clientSecret, { grant_type: 'client_credentials' }, opts, true);
}

/** Trades a consent's code for tokens (RFC 6749 section 4.1.3, PKCE RFC 7636), part two. */
export function exchangeAuthorizationCode(
  config: ClientCredentialsConfig,
  clientSecret: string,
  grant: { readonly code: string; readonly redirectUri: string; readonly codeVerifier: string },
  opts: TokenCallOptions,
): Promise<IssuedToken> {
  return requestToken(
    config,
    clientSecret,
    {
      grant_type: 'authorization_code',
      code: grant.code,
      redirect_uri: grant.redirectUri,
      code_verifier: grant.codeVerifier,
    },
    opts,
    false,
  );
}

/** Uses a refresh token for a new access token (RFC 6749 section 6); `invalid_grant` is permanent. */
export function refreshAccessToken(
  config: ClientCredentialsConfig,
  clientSecret: string,
  refreshToken: string,
  opts: TokenCallOptions,
): Promise<IssuedToken> {
  return requestToken(
    config,
    clientSecret,
    { grant_type: 'refresh_token', refresh_token: refreshToken },
    opts,
    false,
  );
}

async function requestToken(
  config: ClientCredentialsConfig,
  clientSecret: string,
  grant: Readonly<Record<string, string>>,
  opts: TokenCallOptions,
  /** Client credentials send scope and audience on every call; the other grants carry the consent's. */
  withScope: boolean,
): Promise<IssuedToken> {
  const url = config.token_url;
  const clientId = config.client_id;
  if (url === undefined || clientId === undefined) {
    throw new UpstreamError(
      'invalid_request',
      'permanent',
      'the connection has no token_url or client_id',
    );
  }
  const form: Record<string, string> = { ...grant };
  if (withScope && config.scope !== undefined) form['scope'] = config.scope;
  if (withScope && config.audience !== undefined) form['audience'] = config.audience;
  const headers: Record<string, string> = {};
  if (config.client_auth === 'body') {
    form['client_id'] = clientId;
    form['client_secret'] = clientSecret;
  } else {
    headers['authorization'] =
      `Basic ${Buffer.from(`${formEncode(clientId)}:${formEncode(clientSecret)}`).toString('base64')}`;
  }
  const res = await exchange(
    { method: 'POST', url, headers, form },
    {
      timeoutMs: opts.timeoutMs,
      maxResponseBytes: TOKEN_ANSWER_MAX,
      signal: opts.signal,
      dispatcher: opts.dispatcher,
    },
  );
  if (res.status !== 200) {
    const code = errorCodeOf(res.body);
    throw new UpstreamError(
      'upstream_http',
      // Only a 5xx or 429 is worth retrying; a 408 or any other answer means the request is wrong.
      res.status >= 500 || res.status === 429 ? 'transient' : 'permanent',
      `token endpoint answered ${String(res.status)}${code === '' ? '' : ` (${code})`}`,
      // Only the error code is kept, so a caller can tell invalid_grant apart.
      { status: res.status, body: { oauth_error: code } },
    );
  }
  const body = res.body;
  const token = isRecord(body) ? body['access_token'] : undefined;
  const type = isRecord(body) ? body['token_type'] : undefined;
  const expires = isRecord(body) ? body['expires_in'] : undefined;
  if (res.tooLarge || typeof token !== 'string' || token === '' || !headerSafe(token)) {
    throw new UpstreamError(
      'upstream_invalid_response',
      'permanent',
      'token endpoint answered without a usable access_token',
      { status: 200 },
    );
  }
  if (typeof type !== 'string' || type.toLowerCase() !== 'bearer') {
    throw new UpstreamError(
      'upstream_invalid_response',
      'permanent',
      'token endpoint answered with a token_type other than bearer',
      { status: 200 },
    );
  }
  // Some providers send expires_in as a string of digits; the number is what counts.
  const seconds =
    typeof expires === 'string' && /^\d{1,9}$/.test(expires) ? Number(expires) : expires;
  const expiresIn =
    seconds === undefined
      ? DEFAULT_EXPIRES_IN
      : typeof seconds === 'number' &&
          Number.isSafeInteger(seconds) &&
          seconds > 0 &&
          seconds <= MAX_EXPIRES_IN
        ? seconds
        : null;
  if (expiresIn === null) {
    throw new UpstreamError(
      'upstream_invalid_response',
      'permanent',
      'token endpoint answered with an expires_in that is not a whole number of seconds up to 30 days',
      { status: 200 },
    );
  }
  const refresh = isRecord(body) ? body['refresh_token'] : undefined;
  if (refresh !== undefined && (typeof refresh !== 'string' || refresh === '')) {
    throw new UpstreamError(
      'upstream_invalid_response',
      'permanent',
      'token endpoint answered with a refresh_token that is not a string',
      { status: 200 },
    );
  }
  return {
    accessToken: token,
    expiresInSeconds: expiresIn,
    ...(refresh === undefined ? {} : { refreshToken: refresh }),
  };
}
