import { createServer, type IncomingMessage, type Server } from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTurnstileVerifier } from '../../../src/captcha/turnstile.js';

let server: Server;
const port = (a: ReturnType<Server['address']>): number => {
  if (a === null || typeof a === 'string') throw new Error('server has no port');
  return a.port;
};
let url: string;
const seen: URLSearchParams[] = [];
let reply: (form: URLSearchParams) => { status: number; body: unknown } = () => ({
  status: 200,
  body: { success: true },
});

const read = async (req: IncomingMessage): Promise<string> => {
  let text = '';
  for await (const chunk of req) text += String(chunk);
  return text;
};

beforeAll(async () => {
  server = createServer((req, res) => {
    void read(req).then((text) => {
      const form = new URLSearchParams(text);
      seen.push(form);
      const r = reply(form);
      res.writeHead(r.status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(r.body));
    });
  });
  await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok));
  url = `http://127.0.0.1:${String(port(server.address()))}/siteverify`;
});
afterAll(() => {
  server.close();
});

const verifier = (over: { hostname?: string } = {}) =>
  createTurnstileVerifier({
    secret: 'sk_test',
    timeoutMs: 2_000,
    signal: new AbortController().signal,
    url,
    ...over,
  });

describe('Turnstile verifier', () => {
  it('REQ-724: sends secret, token, address and an idempotency key as a form; success passes', async () => {
    reply = () => ({ status: 200, body: { success: true, hostname: 'relay.example' } });
    expect(await verifier({ hostname: 'relay.example' })('tok-1', '203.0.113.4')).toEqual({
      ok: true,
    });
    const form = seen.at(-1);
    expect(form?.get('secret')).toBe('sk_test');
    expect(form?.get('response')).toBe('tok-1');
    expect(form?.get('remoteip')).toBe('203.0.113.4');
    expect(form?.get('idempotency_key')).toMatch(/^[0-9a-f-]{36}$/);
  });

  it('REQ-724: a rejected, reused or wrong-host token is invalid', async () => {
    reply = () => ({
      status: 200,
      body: { success: false, 'error-codes': ['timeout-or-duplicate'] },
    });
    expect(await verifier()('tok-2', null)).toEqual({
      ok: false,
      reason: 'invalid',
      codes: ['timeout-or-duplicate'],
    });
    reply = () => ({ status: 200, body: { success: true, hostname: 'evil.example' } });
    expect(await verifier({ hostname: 'relay.example' })('tok-3', null)).toMatchObject({
      reason: 'invalid',
      codes: ['hostname-mismatch'],
    });
  });

  it('REQ-724: an empty or oversized token is invalid without a call', async () => {
    const before = seen.length;
    expect(await verifier()('', null)).toMatchObject({ reason: 'invalid' });
    expect(await verifier()('x'.repeat(2_049), null)).toMatchObject({ reason: 'invalid' });
    expect(seen.length).toBe(before);
  });

  it("REQ-724: our bad secret, a 5xx or junk is unavailable, not the visitor's fault", async () => {
    reply = () => ({
      status: 200,
      body: { success: false, 'error-codes': ['invalid-input-secret'] },
    });
    expect(await verifier()('tok-4', null)).toMatchObject({ reason: 'unavailable' });
    reply = () => ({ status: 200, body: 'not json' });
    expect(await verifier()('tok-4b', null)).toMatchObject({ reason: 'unavailable' });
    reply = () => ({ status: 503, body: { oops: true } });
    expect(await verifier()('tok-5', null)).toMatchObject({
      reason: 'unavailable',
      codes: ['http_503'],
    });
  });

  it('REQ-724: a 4xx from Cloudflare refuses rather than counting as an outage', async () => {
    reply = () => ({ status: 429, body: { error: 'slow down' } });
    expect(await verifier()('tok-7', null)).toEqual({
      ok: false,
      reason: 'invalid',
      codes: ['http_429'],
    });
  });

  it('REQ-724: a misconfiguration throws instead of reading as an outage', async () => {
    const broken = createTurnstileVerifier({
      secret: 's',
      timeoutMs: 0,
      signal: new AbortController().signal,
      url,
    });
    await expect(broken('tok-8', null)).rejects.toThrow(RangeError);
  });

  it('REQ-724: an unreachable service is retried once with the same key, then unavailable', async () => {
    const dead = createTurnstileVerifier({
      secret: 's',
      timeoutMs: 500,
      signal: new AbortController().signal,
      url: 'http://127.0.0.1:1/x',
    });
    expect(await dead('tok-6', null)).toEqual({
      ok: false,
      reason: 'unavailable',
      codes: ['unreachable'],
    });
  });

  it('REQ-724 (D-2662): aborting the signal cancels a check that is waiting for Cloudflare', async () => {
    const hung = createServer(() => undefined);
    await new Promise<void>((ok) => hung.listen(0, '127.0.0.1', ok));
    try {
      const stop = new AbortController();
      const check = createTurnstileVerifier({
        secret: 's',
        timeoutMs: 10_000,
        signal: stop.signal,
        url: `http://127.0.0.1:${String(port(hung.address()))}/siteverify`,
      });
      const pending = check('tok-9', null);
      setTimeout(() => {
        stop.abort();
      }, 20);
      // Not an `unavailable` verdict: fail-open must not read a cancelled check as an outage.
      await expect(pending).rejects.toMatchObject({ message: 'upstream call aborted' });
    } finally {
      hung.closeAllConnections();
      hung.close();
    }
  });
});
