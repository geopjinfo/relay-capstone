import { MockAgent } from 'undici';
import { afterEach, describe, expect, it } from 'vitest';
import {
  exchangeAuthorizationCode,
  fetchClientCredentialsToken,
  oauthErrorOf,
  refreshAccessToken,
} from '../../src/oauth/client-credentials.js';
import { createSsrfGuardedAgent } from '../../src/http/ssrf-guard.js';

const signal = new AbortController().signal;
const json = { headers: { 'content-type': 'application/json' } };
let agent: MockAgent;

function setup() {
  agent = new MockAgent();
  agent.disableNetConnect();
  return agent.get('https://auth.example.test');
}

const config = {
  token_url: 'https://auth.example.test/oauth/token',
  client_id: 'relay client',
  scope: 'orders.read orders.write',
  client_auth: 'basic',
};

const fetchToken = (c: Record<string, string> = config, secret = 's3cr:et') =>
  fetchClientCredentialsToken(c, secret, { timeoutMs: 1_000, signal, dispatcher: agent });

afterEach(async () => {
  await agent.close();
});

describe('client-credentials token (REQ-466)', () => {
  it('REQ-466: posts the grant as a form with the client in a form-encoded Basic header', async () => {
    const pool = setup();
    let seen: { headers: Record<string, string>; body: string } | undefined;
    pool.intercept({ path: '/oauth/token', method: 'POST' }).reply((opts) => {
      seen = {
        headers: Object.fromEntries(
          Object.entries(opts.headers ?? {}).map(([k, v]) => [k.toLowerCase(), String(v)]),
        ),
        body: typeof opts.body === 'string' ? opts.body : '',
      };
      return {
        statusCode: 200,
        data: { access_token: 'at-123', token_type: 'Bearer', expires_in: 1200 },
        responseOptions: json,
      };
    });
    await expect(fetchToken()).resolves.toEqual({ accessToken: 'at-123', expiresInSeconds: 1200 });
    expect(seen?.headers['content-type']).toBe('application/x-www-form-urlencoded');
    // RFC 6749 2.3.1: id and secret are form-encoded, then joined and base64'd.
    expect(seen?.headers['authorization']).toBe(
      `Basic ${Buffer.from('relay+client:s3cr%3Aet').toString('base64')}`,
    );
    expect(Object.fromEntries(new URLSearchParams(seen?.body))).toEqual({
      grant_type: 'client_credentials',
      scope: 'orders.read orders.write',
    });
  });

  it('REQ-466: client_auth body sends the id and secret in the form, with the audience, and no header', async () => {
    const pool = setup();
    let seen: { auth: unknown; body: string } | undefined;
    pool.intercept({ path: '/oauth/token', method: 'POST' }).reply((opts) => {
      const headers = Object.fromEntries(
        Object.entries(opts.headers ?? {}).map(([k, v]) => [k.toLowerCase(), v]),
      );
      seen = {
        auth: headers['authorization'],
        body: typeof opts.body === 'string' ? opts.body : '',
      };
      return {
        statusCode: 200,
        data: { access_token: 'at', token_type: 'bearer', expires_in: '600' },
        responseOptions: json,
      };
    });
    await expect(
      fetchToken({ ...config, client_auth: 'body', audience: 'https://api.example.test' }),
    ).resolves.toEqual({ accessToken: 'at', expiresInSeconds: 600 });
    expect(seen?.auth).toBeUndefined();
    expect(Object.fromEntries(new URLSearchParams(seen?.body))).toMatchObject({
      client_id: 'relay client',
      client_secret: 's3cr:et',
      audience: 'https://api.example.test',
    });
  });

  it('REQ-466: no expires_in means an hour', async () => {
    setup()
      .intercept({ path: '/oauth/token', method: 'POST' })
      .reply(200, { access_token: 'at', token_type: 'bearer' }, json);
    await expect(fetchToken()).resolves.toEqual({ accessToken: 'at', expiresInSeconds: 3600 });
  });

  it('REQ-466: a refusal is permanent and names the status and error code only', async () => {
    setup()
      .intercept({ path: '/oauth/token', method: 'POST' })
      .reply(401, { error: 'invalid_client', error_description: 'secret s3cr:et is wrong' }, json);
    const err = await fetchToken().catch((e: unknown) => e);
    expect(err).toMatchObject({
      code: 'upstream_http',
      class: 'permanent',
      status: 401,
      message: 'token endpoint answered 401 (invalid_client)',
    });
    expect(JSON.stringify(err)).not.toContain('s3cr');
  });

  it('REQ-466: a 5xx or 429 is transient', async () => {
    const pool = setup();
    pool.intercept({ path: '/oauth/token', method: 'POST' }).reply(503, 'down');
    await expect(fetchToken()).rejects.toMatchObject({ class: 'transient', status: 503 });
    pool.intercept({ path: '/oauth/token', method: 'POST' }).reply(429, '');
    await expect(fetchToken()).rejects.toMatchObject({ class: 'transient', status: 429 });
  });

  it('REQ-466: a 200 without a usable bearer token is permanent', async () => {
    const answers: object[] = [
      { token_type: 'bearer' },
      { access_token: '', token_type: 'bearer' },
      { access_token: 'a\nb', token_type: 'bearer' },
      { access_token: 'at', token_type: 'mac' },
      { access_token: 'at', token_type: 'bearer', expires_in: 0 },
      { access_token: 'at', token_type: 'bearer', expires_in: 31 * 24 * 3600 },
      { access_token: 'at', token_type: 'bearer', expires_in: 1.5 },
    ];
    for (const body of answers) {
      setup().intercept({ path: '/oauth/token', method: 'POST' }).reply(200, body, json);
      await expect(fetchToken(), JSON.stringify(body)).rejects.toMatchObject({
        code: 'upstream_invalid_response',
        class: 'permanent',
      });
      await agent.close();
    }
    setup();
  });

  it('REQ-466: a 408, a redirect or any other non-200 is permanent, and no redirect is followed', async () => {
    const pool = setup();
    pool.intercept({ path: '/oauth/token', method: 'POST' }).reply(408, '');
    await expect(fetchToken()).rejects.toMatchObject({ class: 'permanent', status: 408 });
    pool
      .intercept({ path: '/oauth/token', method: 'POST' })
      .reply(302, '', { headers: { location: 'https://auth.example.test/elsewhere' } });
    await expect(fetchToken()).rejects.toMatchObject({ class: 'permanent', status: 302 });
    // Nothing was asked of /elsewhere: an unmatched call would throw, not answer.
    agent.assertNoPendingInterceptors();
  });

  it('REQ-466: an answer over 64 KiB is refused unread, as an unusable answer', async () => {
    setup()
      .intercept({ path: '/oauth/token', method: 'POST' })
      .reply(200, { access_token: 'a'.repeat(65 * 1024), token_type: 'bearer' }, json);
    await expect(fetchToken()).rejects.toMatchObject({
      code: 'upstream_invalid_response',
      class: 'permanent',
    });
  });

  it('REQ-466: a timeout or a lost connection is transient', async () => {
    const pool = setup();
    pool
      .intercept({ path: '/oauth/token', method: 'POST' })
      .reply(200, { access_token: 'at', token_type: 'bearer' }, json)
      .delay(500);
    await expect(
      fetchClientCredentialsToken(config, 's', { timeoutMs: 50, signal, dispatcher: agent }),
    ).rejects.toMatchObject({ code: 'upstream_timeout', class: 'transient' });
    pool.intercept({ path: '/oauth/token', method: 'POST' }).replyWithError(new Error('reset'));
    await expect(fetchToken()).rejects.toMatchObject({ class: 'transient' });
  });

  it('REQ-466: the SSRF guard blocks a token_url on a private address before anything is sent', async () => {
    const guarded = createSsrfGuardedAgent({ allow: [] });
    try {
      await expect(
        fetchClientCredentialsToken(
          { ...config, token_url: 'http://127.0.0.1:9/oauth/token' },
          's',
          { timeoutMs: 1_000, signal, dispatcher: guarded },
        ),
      ).rejects.toMatchObject({ code: 'destination_blocked', class: 'permanent' });
    } finally {
      await guarded.close();
    }
    setup();
  });
});

describe('authorization code and refresh grants (REQ-466 part two)', () => {
  const opts = () => ({ timeoutMs: 1_000, signal, dispatcher: agent });
  const capture = () => {
    const seen: Record<string, string>[] = [];
    const pool = setup();
    return { seen, pool };
  };

  it('REQ-466: the code exchange sends the code, redirect URI and PKCE verifier, and returns the refresh token', async () => {
    const { seen, pool } = capture();
    pool.intercept({ path: '/oauth/token', method: 'POST' }).reply((o) => {
      seen.push(Object.fromEntries(new URLSearchParams(typeof o.body === 'string' ? o.body : '')));
      return {
        statusCode: 200,
        data: { access_token: 'at', token_type: 'bearer', expires_in: 600, refresh_token: 'rt' },
        responseOptions: json,
      };
    });
    await expect(
      exchangeAuthorizationCode(
        config,
        's',
        {
          code: 'c0de',
          redirectUri: 'https://relay.test/connections/oauth/callback',
          codeVerifier: 'v',
        },
        opts(),
      ),
    ).resolves.toEqual({ accessToken: 'at', expiresInSeconds: 600, refreshToken: 'rt' });
    // The consent fixed the scope, so the exchange doesn't send it again.
    expect(seen).toEqual([
      {
        grant_type: 'authorization_code',
        code: 'c0de',
        redirect_uri: 'https://relay.test/connections/oauth/callback',
        code_verifier: 'v',
      },
    ]);
  });

  it('REQ-466: a refresh sends the refresh token and returns a rotated one only when given', async () => {
    const { seen, pool } = capture();
    pool.intercept({ path: '/oauth/token', method: 'POST' }).reply((o) => {
      seen.push(Object.fromEntries(new URLSearchParams(typeof o.body === 'string' ? o.body : '')));
      return {
        statusCode: 200,
        data: { access_token: 'at2', token_type: 'bearer' },
        responseOptions: json,
      };
    });
    await expect(refreshAccessToken(config, 's', 'rt', opts())).resolves.toEqual({
      accessToken: 'at2',
      expiresInSeconds: 3600,
    });
    expect(seen).toEqual([{ grant_type: 'refresh_token', refresh_token: 'rt' }]);
  });

  it('REQ-466: a refused refresh token is permanent and names invalid_grant, so the caller can revoke', async () => {
    setup()
      .intercept({ path: '/oauth/token', method: 'POST' })
      .reply(400, { error: 'invalid_grant', error_description: 'rt was revoked' }, json);
    const err = await refreshAccessToken(config, 's', 'rt', opts()).catch((e: unknown) => e);
    expect(err).toMatchObject({ class: 'permanent', status: 400 });
    expect(oauthErrorOf(err)).toBe('invalid_grant');
    expect(JSON.stringify(err)).not.toContain('revoked');
    expect(oauthErrorOf(new Error('x'))).toBeNull();
  });

  it('REQ-466: a refresh_token that is not a string is an unusable answer', async () => {
    setup()
      .intercept({ path: '/oauth/token', method: 'POST' })
      .reply(200, { access_token: 'at', token_type: 'bearer', refresh_token: 7 }, json);
    await expect(refreshAccessToken(config, 's', 'rt', opts())).rejects.toMatchObject({
      code: 'upstream_invalid_response',
    });
  });
});
