import { UpstreamError } from '@relay/engine';
import { MockAgent } from 'undici';
import { afterEach, describe, expect, it } from 'vitest';
import { HttpSideEffectClient } from '../../src/http/side-effect-client.js';

const signal = new AbortController().signal;
const json = { headers: { 'content-type': 'application/json; charset=utf-8' } };
let agent: MockAgent;

function client(overrides: { timeoutMs?: number; maxResponseBytes?: number } = {}) {
  agent = new MockAgent();
  agent.disableNetConnect();
  return {
    pool: agent.get('http://world.test'),
    http: new HttpSideEffectClient({
      timeoutMs: 1000,
      maxResponseBytes: 1024,
      dispatcher: agent,
      ...overrides,
    }),
  };
}

afterEach(async () => {
  await agent.close();
});

describe('HttpSideEffectClient', () => {
  it('REQ-009: a POST sends the JSON body and the step key, and parses a JSON reply', async () => {
    const { pool, http } = client();
    let seen: { headers: unknown; body: unknown } | undefined;
    pool.intercept({ path: '/chat/message', method: 'POST' }).reply((opts) => {
      seen = { headers: opts.headers, body: opts.body };
      return { statusCode: 200, data: { delivered: true }, responseOptions: json };
    });
    const res = await http.send(
      {
        method: 'POST',
        url: 'http://world.test/chat/message',
        headers: { 'x-trace': 't1' },
        body: { channel: '#support', message: 'hi' },
        idempotencyKey: 'run_1:3',
      },
      signal,
    );
    expect(res).toEqual({ status: 200, body: { delivered: true }, replayed: false });
    expect(seen?.headers).toMatchObject({
      'idempotency-key': 'run_1:3',
      'content-type': 'application/json',
      'x-trace': 't1',
    });
    expect(JSON.parse(String(seen?.body))).toEqual({ channel: '#support', message: 'hi' });
  });

  it('REQ-009: x-mockworld-replayed: true is reported as a replay', async () => {
    const { pool, http } = client();
    pool
      .intercept({ path: '/orders/ord_1/refund', method: 'POST' })
      .reply(200, { ok: true }, { headers: { ...json.headers, 'x-mockworld-replayed': 'true' } });
    const res = await http.send(
      {
        method: 'POST',
        url: 'http://world.test/orders/ord_1/refund',
        headers: {},
        body: {},
        idempotencyKey: 'k',
      },
      signal,
    );
    expect(res.replayed).toBe(true);
  });

  it('REQ-010: a GET sends no body and no key, and a non-JSON reply stays text', async () => {
    const { pool, http } = client();
    let seen: { headers: unknown; body: unknown } | undefined;
    pool.intercept({ path: '/status', method: 'GET' }).reply((opts) => {
      seen = { headers: opts.headers, body: opts.body };
      return {
        statusCode: 200,
        data: 'fine',
        responseOptions: { headers: { 'content-type': 'text/plain' } },
      };
    });
    const res = await http.send(
      { method: 'GET', url: 'http://world.test/status', headers: {}, body: { x: 1 } },
      signal,
    );
    expect(res.body).toBe('fine');
    expect(seen?.body).toBeUndefined();
    expect(seen?.headers).not.toHaveProperty('idempotency-key');
  });

  it('REQ-494: a PATCH sends its body and key; a HEAD sends no body, and its content-length is not a body over the cap; OPTIONS goes out', async () => {
    const { pool, http } = client({ maxResponseBytes: 16 });
    let patched: unknown;
    pool.intercept({ path: '/orders/1', method: 'PATCH' }).reply((opts) => {
      patched = { body: opts.body, headers: opts.headers };
      return { statusCode: 200, data: { ok: true }, responseOptions: json };
    });
    let head: unknown = 'unset';
    pool.intercept({ path: '/files/big', method: 'HEAD' }).reply((opts) => {
      head = opts.body;
      return {
        statusCode: 200,
        data: '',
        responseOptions: { headers: { 'content-length': '1000000', 'content-type': 'text/plain' } },
      };
    });
    await http.send(
      {
        method: 'PATCH',
        url: 'http://world.test/orders/1',
        headers: {},
        body: { status: 'paid' },
        idempotencyKey: 'run_1:2',
      },
      signal,
    );
    expect(patched).toMatchObject({
      body: '{"status":"paid"}',
      headers: { 'idempotency-key': 'run_1:2' },
    });
    const res = await http.send(
      { method: 'HEAD', url: 'http://world.test/files/big', headers: {}, body: { x: 1 } },
      signal,
    );
    expect(res).toEqual({ status: 200, body: '', replayed: false });
    expect(head).toBeUndefined();
    pool.intercept({ path: '/orders', method: 'OPTIONS' }).reply(204, '');
    await expect(
      http.send({ method: 'OPTIONS', url: 'http://world.test/orders', headers: {} }, signal),
    ).resolves.toMatchObject({ status: 204 });
  });

  it.each([
    [500, 'transient'],
    [503, 'transient'],
    [408, 'transient'],
    [429, 'transient'],
    [400, 'permanent'],
    [404, 'permanent'],
    [409, 'permanent'],
  ] as const)(
    'REQ-054: a %i throws upstream_http, %s, with status and body',
    async (status, errorClass) => {
      const { pool, http } = client();
      pool.intercept({ path: '/x', method: 'POST' }).reply(status, { error: 'nope' }, json);
      const err = await http
        .send({ method: 'POST', url: 'http://world.test/x', headers: {}, body: {} }, signal)
        .catch((e: unknown) => e);
      expect(err).toBeInstanceOf(UpstreamError);
      expect(err).toMatchObject({
        code: 'upstream_http',
        class: errorClass,
        status,
        body: { error: 'nope' },
      });
    },
  );

  it('REQ-054: a redirect is not followed; it fails permanent like any other non-2xx', async () => {
    const { pool, http } = client();
    pool
      .intercept({ path: '/x', method: 'GET' })
      .reply(302, '', { headers: { location: 'http://evil.test/' } });
    await expect(
      http.send({ method: 'GET', url: 'http://world.test/x', headers: {} }, signal),
    ).rejects.toMatchObject({ code: 'upstream_http', class: 'permanent', status: 302 });
  });

  it('REQ-054: a connection error is upstream_network, transient', async () => {
    const { pool, http } = client();
    pool.intercept({ path: '/x', method: 'GET' }).replyWithError(new Error('ECONNREFUSED'));
    await expect(
      http.send({ method: 'GET', url: 'http://world.test/x', headers: {} }, signal),
    ).rejects.toMatchObject({ code: 'upstream_network', class: 'transient' });
  });

  it('REQ-054: a call past its timeout is upstream_timeout, transient', async () => {
    const { pool, http } = client({ timeoutMs: 20 });
    pool.intercept({ path: '/x', method: 'GET' }).reply(200, {}, json).delay(500);
    await expect(
      http.send({ method: 'GET', url: 'http://world.test/x', headers: {} }, signal),
    ).rejects.toMatchObject({ code: 'upstream_timeout', class: 'transient' });
  });

  it('REQ-054: an abort from the caller (lease loss) ends the call as upstream_timeout', async () => {
    const { pool, http } = client();
    pool.intercept({ path: '/x', method: 'GET' }).reply(200, {}, json).delay(500);
    const controller = new AbortController();
    const pending = http.send(
      { method: 'GET', url: 'http://world.test/x', headers: {} },
      controller.signal,
    );
    controller.abort();
    await expect(pending).rejects.toMatchObject({ code: 'upstream_timeout', class: 'transient' });
  });

  it('REQ-076: a body over the cap fails response_too_large, permanent, while streaming', async () => {
    const { pool, http } = client({ maxResponseBytes: 16 });
    pool.intercept({ path: '/big', method: 'GET' }).reply(200, 'x'.repeat(17), {
      headers: { 'content-type': 'text/plain' },
    });
    pool.intercept({ path: '/big', method: 'GET' }).reply(200, 'x'.repeat(16), {
      headers: { 'content-type': 'text/plain' },
    });
    await expect(
      http.send({ method: 'GET', url: 'http://world.test/big', headers: {} }, signal),
    ).rejects.toMatchObject({ code: 'response_too_large', class: 'permanent' });
    expect(
      (await http.send({ method: 'GET', url: 'http://world.test/big', headers: {} }, signal)).body,
    ).toBe('x'.repeat(16));
  });

  it('REQ-076: a 2xx JSON body that does not parse is upstream_invalid_response, permanent', async () => {
    const { pool, http } = client();
    pool.intercept({ path: '/x', method: 'GET' }).reply(200, '{"half":', json);
    await expect(
      http.send({ method: 'GET', url: 'http://world.test/x', headers: {} }, signal),
    ).rejects.toMatchObject({ code: 'upstream_invalid_response', class: 'permanent' });
  });
});

describe('HttpSideEffectClient per-call caps (REQ-465)', () => {
  it('REQ-465: a step’s response cap lowers the client’s and can’t raise it', async () => {
    const { pool, http } = client({ maxResponseBytes: 1024 });
    pool
      .intercept({ path: '/big', method: 'GET' })
      .reply(200, { pad: 'x'.repeat(200) }, json)
      .times(2);
    await expect(
      http.send(
        { method: 'GET', url: 'http://world.test/big', headers: {}, maxResponseBytes: 100 },
        signal,
      ),
    ).rejects.toMatchObject({
      code: 'response_too_large',
      message: 'upstream response is over 100 bytes',
    });
    // Asking for more than the worker allows gets the worker's cap, which this reply fits.
    await expect(
      http.send(
        { method: 'GET', url: 'http://world.test/big', headers: {}, maxResponseBytes: 1_000_000 },
        signal,
      ),
    ).resolves.toMatchObject({ status: 200 });
  });

  it('REQ-465: a step’s timeout shortens the client’s', async () => {
    const { pool, http } = client({ timeoutMs: 5_000 });
    pool.intercept({ path: '/slow', method: 'GET' }).reply(200, {}, json).delay(1_000);
    const started = Date.now();
    await expect(
      http.send(
        { method: 'GET', url: 'http://world.test/slow', headers: {}, timeoutMs: 100 },
        signal,
      ),
    ).rejects.toMatchObject({ code: 'upstream_timeout' });
    expect(Date.now() - started).toBeLessThan(900);
  });

  it('REQ-463: a binary GET answers a 2xx body as its exact bytes, whatever its content type', async () => {
    const { pool, http } = client();
    const bytes = Buffer.from([0x25, 0x50, 0x44, 0x46, 0x00, 0xff, 0xfe, 0x7b]);
    let accept: unknown;
    pool.intercept({ path: '/files/a.pdf', method: 'GET' }).reply((opts) => {
      accept = new Headers(Object.entries(opts.headers ?? {})).get('accept');
      return { statusCode: 200, data: bytes, responseOptions: json };
    });
    const res = await http.send(
      { method: 'GET', url: 'http://world.test/files/a.pdf', headers: {}, binary: true },
      signal,
    );
    expect(res.status).toBe(200);
    expect(res.body).toBeInstanceOf(Uint8Array);
    expect(res.body instanceof Uint8Array && Buffer.from(res.body).equals(bytes)).toBe(true);
    expect(accept).toBe('*/*');
  });

  it('REQ-463: a binary GET keeps a non-2xx body as text and its class, and stops at the cap', async () => {
    const { pool, http } = client({ maxResponseBytes: 8 });
    pool.intercept({ path: '/gone', method: 'GET' }).reply(404, 'no such file');
    await expect(
      http.send(
        { method: 'GET', url: 'http://world.test/gone', headers: {}, binary: true },
        signal,
      ),
    ).rejects.toMatchObject({ code: 'upstream_http', class: 'permanent', status: 404 });
    pool.intercept({ path: '/big', method: 'GET' }).reply(200, Buffer.alloc(9));
    await expect(
      http.send({ method: 'GET', url: 'http://world.test/big', headers: {}, binary: true }, signal),
    ).rejects.toMatchObject({ code: 'response_too_large', class: 'permanent' });
  });

  it('REQ-572: a status the request lists is an answer; one it doesn’t list still throws, 2xx included', async () => {
    const { pool, http } = client();
    pool
      .intercept({ path: '/customers/c_9', method: 'GET' })
      .reply(404, { error: 'no such customer' }, json);
    const res = await http.send(
      {
        method: 'GET',
        url: 'http://world.test/customers/c_9',
        headers: {},
        successStatuses: [200, 404],
      },
      signal,
    );
    expect(res).toEqual({ status: 404, body: { error: 'no such customer' }, replayed: false });
    pool.intercept({ path: '/customers/c_8', method: 'GET' }).reply(201, { id: 'c_8' }, json);
    await expect(
      http.send(
        {
          method: 'GET',
          url: 'http://world.test/customers/c_8',
          headers: {},
          successStatuses: [404],
        },
        signal,
      ),
    ).rejects.toMatchObject({ code: 'upstream_http', class: 'permanent', status: 201 });
    pool.intercept({ path: '/busy', method: 'GET' }).reply(503, 'later');
    await expect(
      http.send(
        { method: 'GET', url: 'http://world.test/busy', headers: {}, successStatuses: [404] },
        signal,
      ),
    ).rejects.toMatchObject({ code: 'upstream_http', class: 'transient', status: 503 });
  });

  it('REQ-572: a listed 3xx answers the step, and the redirect is still not followed', async () => {
    const { pool, http } = client();
    pool
      .intercept({ path: '/moved', method: 'GET' })
      .reply(302, '', { headers: { location: 'http://evil.test/steal' } });
    const evil = agent.get('http://evil.test');
    let reached = false;
    evil
      .intercept({ path: '/steal', method: 'GET' })
      .reply(() => {
        reached = true;
        return { statusCode: 200, data: '' };
      })
      .persist();
    const res = await http.send(
      {
        method: 'GET',
        url: 'http://world.test/moved',
        headers: { authorization: 'Bearer secret' },
        successStatuses: [302],
      },
      signal,
    );
    expect(res.status).toBe(302);
    expect(reached).toBe(false);
  });

  it('REQ-572: a listed status still fails on a body over the cap or JSON that doesn’t parse', async () => {
    const { pool, http } = client({ maxResponseBytes: 8 });
    pool.intercept({ path: '/big', method: 'GET' }).reply(409, 'x'.repeat(9));
    await expect(
      http.send(
        { method: 'GET', url: 'http://world.test/big', headers: {}, successStatuses: [409] },
        signal,
      ),
    ).rejects.toMatchObject({ code: 'response_too_large', class: 'permanent', status: 409 });
    pool.intercept({ path: '/bad', method: 'GET' }).reply(409, '{nope', json);
    await expect(
      http.send(
        { method: 'GET', url: 'http://world.test/bad', headers: {}, successStatuses: [409] },
        signal,
      ),
    ).rejects.toMatchObject({ code: 'upstream_invalid_response', status: 409 });
  });
});
