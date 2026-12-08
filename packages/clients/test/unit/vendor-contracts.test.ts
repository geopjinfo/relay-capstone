import { readFileSync } from 'node:fs';
import { UpstreamError } from '@relay/engine';
import { Headers, MockAgent } from 'undici';
import { afterEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { ResendTransport } from '../../src/email/resend-transport.js';
import { HttpSideEffectClient } from '../../src/http/side-effect-client.js';
import {
  fetchClientCredentialsToken,
  oauthErrorOf,
  refreshAccessToken,
} from '../../src/oauth/client-credentials.js';

// REQ-477: the answers vendors document, played back through the real HTTP client, so a change in
// how we read them shows up here before it shows up against the vendor.
const Answers = z.object({
  source: z.string(),
  answers: z.record(z.string(), z.object({ status: z.number().int(), body: z.unknown() })),
});
const fixture = (name: string) =>
  Answers.parse(
    JSON.parse(readFileSync(new URL(`../fixtures/vendors/${name}.json`, import.meta.url), 'utf8')),
  ).answers;
const resend = fixture('resend');
const oauth2 = fixture('oauth2');

function answer(answers: typeof resend, name: string) {
  const a = answers[name];
  if (a === undefined) throw new Error(`no fixture answer ${name}`);
  return a;
}

const json = { headers: { 'content-type': 'application/json' } };
const signal = new AbortController().signal;
let agent: MockAgent | undefined;
afterEach(async () => {
  await agent?.close();
  agent = undefined;
});

/** A fresh agent per answer; the one before is closed first, so none outlives its call. */
async function mock(origin: string) {
  await agent?.close();
  const fresh = new MockAgent();
  fresh.disableNetConnect();
  agent = fresh;
  return { pool: fresh.get(origin), dispatcher: fresh };
}

describe('Resend recorded answers through the HTTP client (REQ-477)', () => {
  const message = { from: 'Shop <hi@shop.test>', to: 'ana@example.com', subject: 'Hi', text: 'Hi' };
  const options = { idempotencyKey: 'run_1:4', credential: 're_test', signal };

  async function send(name: string, seen: { key?: string | undefined } = {}) {
    const a = answer(resend, name);
    const { pool, dispatcher } = await mock('https://api.resend.com');
    pool.intercept({ path: '/emails', method: 'POST' }).reply((opts) => {
      const headers = new Headers(opts.headers);
      seen.key = headers.get('idempotency-key') ?? undefined;
      return { statusCode: a.status, data: JSON.stringify(a.body), responseOptions: json };
    });
    const client = new HttpSideEffectClient({
      timeoutMs: 1_000,
      maxResponseBytes: 64 * 1024,
      dispatcher,
    });
    return new ResendTransport({ client }).send(message, options);
  }

  async function refusal(name: string): Promise<UpstreamError> {
    const err: unknown = await send(name).then(
      () => null,
      (e: unknown) => e,
    );
    if (!(err instanceof UpstreamError)) throw new Error(`${name} did not fail with UpstreamError`);
    return err;
  }

  it('REQ-477: the documented send answer gives the message id, and the step key goes out as Idempotency-Key', async () => {
    const seen: { key?: string | undefined } = {};
    await expect(send('sent', seen)).resolves.toEqual({
      messageId: '49a3999c-0ce1-4ea6-ab68-afcd6dc2e794',
      status: 200,
      replayed: false,
    });
    expect(seen.key).toBe('run_1:4');
  });

  it('REQ-477: a 409 for a send still in flight with the same key is retried, any other 409 is not', async () => {
    expect((await refusal('concurrent_idempotent_requests')).class).toBe('transient');
    expect((await refusal('invalid_idempotent_request')).class).toBe('permanent');
  });

  it('REQ-477: rate limits and server errors are retried; a bad request or key is not', async () => {
    expect((await refusal('rate_limit_exceeded')).class).toBe('transient');
    expect((await refusal('application_error')).class).toBe('transient');
    expect((await refusal('missing_required_field')).class).toBe('permanent');
    expect((await refusal('missing_api_key')).class).toBe('permanent');
  });
});

describe('OAuth2 token answers as the RFCs print them (REQ-477)', () => {
  const config = {
    token_url: 'https://auth.example.test/token',
    client_id: 's6BhdRkqt3',
    client_auth: 'basic',
  };
  let dispatcher: MockAgent | undefined;
  const opts = () => ({ timeoutMs: 1_000, signal, dispatcher });

  async function token(name: string) {
    const a = answer(oauth2, name);
    const mocked = await mock('https://auth.example.test');
    dispatcher = mocked.dispatcher;
    mocked.pool
      .intercept({ path: '/token', method: 'POST' })
      .reply(() => ({ statusCode: a.status, data: JSON.stringify(a.body), responseOptions: json }));
  }

  async function refused(call: Promise<unknown>): Promise<UpstreamError> {
    const err: unknown = await call.then(
      () => null,
      (e: unknown) => e,
    );
    if (!(err instanceof UpstreamError)) throw new Error('the token call did not fail');
    return err;
  }

  it("REQ-477: RFC 6750's bearer answer gives the token, its lifetime and the refresh token", async () => {
    await token('rfc6750_bearer');
    await expect(refreshAccessToken(config, 'secret', 'old', opts())).resolves.toEqual({
      accessToken: 'mF_9.B5f-4.1JqM',
      expiresInSeconds: 3600,
      refreshToken: 'tGzv3JOkF0XG5Qx2TlKWIA',
    });
  });

  it("REQ-477: RFC 6749's placeholder token_type is refused, so a non-bearer token is never sent", async () => {
    await token('rfc6749_example_type');
    const err = await refused(fetchClientCredentialsToken(config, 'secret', opts()));
    expect(err.class).toBe('permanent');
    expect(err.message).toContain('token_type other than bearer');
  });

  it('REQ-477: error answers keep only the code, never the description that can echo a token', async () => {
    await token('invalid_grant');
    const grant = await refused(refreshAccessToken(config, 'secret', 'old', opts()));
    expect(oauthErrorOf(grant)).toBe('invalid_grant');
    expect(grant.class).toBe('permanent');
    expect(JSON.stringify(grant.body)).not.toContain('tGzv3JOkF0XG5Qx2TlKWIA');
    expect(grant.message).not.toContain('tGzv3JOkF0XG5Qx2TlKWIA');

    await token('invalid_client');
    const client = await refused(fetchClientCredentialsToken(config, 'secret', opts()));
    expect(oauthErrorOf(client)).toBe('invalid_client');
    expect(client.status).toBe(401);

    await token('rfc6749_invalid_request');
    expect(oauthErrorOf(await refused(fetchClientCredentialsToken(config, 'secret', opts())))).toBe(
      'invalid_request',
    );
  });
});
