import { MockAgent } from 'undici';
import { afterEach, describe, expect, it } from 'vitest';
import { fetchClientCredentialsToken } from '../../src/oauth/client-credentials.js';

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
});
