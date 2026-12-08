import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { Agent } from 'undici';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { exchange, fetchText, transportError } from '../../src/http/exchange.js';
import { HttpSideEffectClient } from '../../src/http/side-effect-client.js';

// Real sockets: MockAgent sends no content-length and never trips undici's own timeouts.
type Handler = (req: IncomingMessage, res: ServerResponse) => void;
const routes = new Map<string, Handler>();
let server: Server;
let base = '';
const signal = new AbortController().signal;
const http = new HttpSideEffectClient({ timeoutMs: 2000, maxResponseBytes: 1024 });

beforeAll(async () => {
  server = createServer((req, res) => {
    const handler = routes.get(req.url ?? '');
    if (handler === undefined) {
      res.writeHead(404).end();
      return;
    }
    handler(req, res);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address: AddressInfo | string | null = server.address();
  if (address === null || typeof address === 'string') throw new Error('no port');
  base = `http://127.0.0.1:${String(address.port)}`;
});

afterAll(async () => {
  server.closeAllConnections();
  await new Promise<void>((resolve) =>
    server.close(() => {
      resolve();
    }),
  );
});

function route(path: string, handler: Handler): string {
  routes.set(path, handler);
  return `${base}${path}`;
}

// Lets an 'error' event from a destroyed body fire; vitest fails the run if it goes unhandled.
const settle = () => new Promise((resolve) => setTimeout(resolve, 50));

describe('exchange over a real socket', () => {
  it('REQ-076: a content-length over the cap fails response_too_large and leaves no unhandled error', async () => {
    const url = route('/big-declared', (_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json', 'content-length': 2000 });
      res.end(JSON.stringify({ pad: 'x'.repeat(1990) }).slice(0, 2000));
    });
    await expect(http.send({ method: 'GET', url, headers: {} }, signal)).rejects.toMatchObject({
      code: 'response_too_large',
      class: 'permanent',
      status: 200,
      replayed: false,
    });
    await settle();
  });

  it('REQ-051: an over-cap or unparseable 2xx replay keeps its status and replay flag', async () => {
    const big = route('/big-replay', (_req, res) => {
      res.writeHead(200, { 'content-type': 'text/plain', 'x-mockworld-replayed': 'true' });
      res.end('x'.repeat(2048));
    });
    const half = route('/half-replay', (_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json', 'x-mockworld-replayed': 'true' });
      res.end('{"half":');
    });
    await expect(http.send({ method: 'GET', url: big, headers: {} }, signal)).rejects.toMatchObject(
      {
        code: 'response_too_large',
        status: 200,
        replayed: true,
      },
    );
    await expect(
      http.send({ method: 'GET', url: half, headers: {} }, signal),
    ).rejects.toMatchObject({
      code: 'upstream_invalid_response',
      status: 200,
      replayed: true,
    });
    await settle();
  });

  it('REQ-076: a chunked body over the cap fails response_too_large, counting bytes, not characters', async () => {
    const url = route('/big-chunked', (_req, res) => {
      res.writeHead(200, { 'content-type': 'text/plain' });
      for (let i = 0; i < 4; i++) res.write('é'.repeat(200));
      res.end();
    });
    await expect(http.send({ method: 'GET', url, headers: {} }, signal)).rejects.toMatchObject({
      code: 'response_too_large',
    });
    await settle();
  });

  it('REQ-054: an over-cap 503 keeps its status and transient class instead of response_too_large', async () => {
    const url = route('/big-503', (_req, res) => {
      res.writeHead(503, { 'content-type': 'text/html', 'content-length': 4096 });
      res.end('x'.repeat(4096));
    });
    await expect(http.send({ method: 'GET', url, headers: {} }, signal)).rejects.toMatchObject({
      code: 'upstream_http',
      class: 'transient',
      status: 503,
    });
    await settle();
  });

  it('REQ-054: undici header timeouts are upstream_timeout, transient', async () => {
    const url = route('/stall', () => undefined);
    const dispatcher = new Agent({ headersTimeout: 30 });
    await expect(
      exchange(
        { method: 'GET', url, headers: {} },
        { timeoutMs: 5000, maxResponseBytes: 1024, signal, dispatcher },
      ),
    ).rejects.toMatchObject({ code: 'upstream_timeout', class: 'transient' });
    await dispatcher.close();
  });

  it('REQ-010: a definition Content-Type or Accept in any case replaces the default, never doubles it', async () => {
    let seen: string[] = [];
    const url = route('/headers', (req, res) => {
      seen = req.rawHeaders;
      res.writeHead(200, { 'content-type': 'application/json' }).end('{}');
    });
    await http.send(
      {
        method: 'POST',
        url,
        headers: { 'Content-Type': 'text/plain', Accept: 'text/html' },
        body: { a: 1 },
      },
      signal,
    );
    const values = (name: string) =>
      seen.flatMap((v, i) => (i % 2 === 0 && v.toLowerCase() === name ? [seen[i + 1]] : []));
    expect(values('content-type')).toEqual(['application/json']);
    expect(values('accept')).toEqual(['text/html']);
  });

  it('REQ-010: an empty JSON body, on a 204 or a 200, is null rather than invalid JSON', async () => {
    const empty204 = route('/no-content', (_req, res) => {
      res.writeHead(204, { 'content-type': 'application/json' }).end();
    });
    const empty200 = route('/empty', (_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' }).end('');
    });
    for (const url of [empty204, empty200]) {
      const res = await http.send(
        { method: 'DELETE', url, headers: {}, idempotencyKey: 'k' },
        signal,
      );
      expect(res.body).toBeNull();
    }
  });

  it('REQ-054: a header undici refuses to send is invalid_request, permanent, not a connection error', async () => {
    const url = route('/never', (_req, res) => res.writeHead(200).end());
    await expect(
      http.send({ method: 'GET', url, headers: { 'x-a': 'v\r\nx-evil: 1' } }, signal),
    ).rejects.toMatchObject({ code: 'invalid_request', class: 'permanent' });
  });

  it('REQ-064: a timeout or cap that a timer cannot take is a RangeError naming the value', async () => {
    for (const [timeoutMs, maxResponseBytes] of [
      [-5, 1024],
      [1.5, 1024],
      [2 ** 33, 1024],
      [1000, 0],
    ] as const) {
      await expect(
        exchange(
          { method: 'GET', url: base, headers: {} },
          { timeoutMs, maxResponseBytes, signal },
        ),
      ).rejects.toThrow(RangeError);
    }
  });
});

describe('fetchText over a real socket', () => {
  const opts = { timeoutMs: 2000, maxResponseBytes: 1024, signal };

  it('REQ-493: returns the body unparsed with its media type, and sends the accept header given', async () => {
    let accept: string | undefined;
    const url = route('/text-json', (req, res) => {
      accept = req.headers.accept;
      res.writeHead(200, { 'content-type': 'Application/JSON; charset=utf-8' }).end('{ "a": 1 }');
    });
    expect(await fetchText(url, 'application/yaml', opts)).toEqual({
      status: 200,
      mediaType: 'application/json',
      text: '{ "a": 1 }',
      tooLarge: false,
    });
    expect(accept).toBe('application/yaml');
  });

  it('REQ-493: a character split across chunks decodes whole, and the cap counts bytes', async () => {
    const emoji = Buffer.from('\u{1F600}', 'utf8');
    const url = route('/text-split', (_req, res) => {
      res.writeHead(200, { 'content-type': 'application/yaml' });
      res.write(Buffer.concat([Buffer.from('a: '), emoji.subarray(0, 2)]));
      setTimeout(() => res.end(emoji.subarray(2)), 20);
    });
    expect(await fetchText(url, '*/*', { ...opts, maxResponseBytes: 7 })).toEqual({
      status: 200,
      mediaType: 'application/yaml',
      text: 'a: \u{1F600}',
      tooLarge: false,
    });
    expect(await fetchText(url, '*/*', { ...opts, maxResponseBytes: 6 })).toMatchObject({
      text: null,
      tooLarge: true,
    });
    await settle();
  });

  it('REQ-493: a body over the cap comes back as null text and leaves no unhandled error', async () => {
    const url = route('/text-big', (_req, res) => {
      res.writeHead(200);
      res.end('x'.repeat(4096));
    });
    expect(await fetchText(url, '*/*', opts)).toMatchObject({
      status: 200,
      text: null,
      tooLarge: true,
    });
    await settle();
  });

  it('REQ-493: a non-2xx body is dropped unread', async () => {
    const url = route('/text-404', (_req, res) => {
      res.writeHead(404);
      res.end('x'.repeat(4096));
    });
    expect(await fetchText(url, '*/*', opts)).toMatchObject({
      status: 404,
      text: null,
      tooLarge: false,
    });
    await settle();
  });

  it('REQ-493: a refused timeout is a RangeError before anything is sent', async () => {
    await expect(fetchText(`${base}/x`, '*/*', { ...opts, timeoutMs: 0 })).rejects.toThrow(
      RangeError,
    );
  });
});

describe('a connection that was never made', () => {
  const idle = new AbortController().signal;
  const errno = (code: string): Error =>
    Object.assign(new Error(`connect ${code}`), { code, syscall: 'connect' });

  it('REQ-585: a refused port is upstream_network, transient, and marked not sent', async () => {
    const closed = createServer();
    await new Promise<void>((resolve) => closed.listen(0, '127.0.0.1', resolve));
    const address: AddressInfo | string | null = closed.address();
    if (address === null || typeof address === 'string') throw new Error('no port');
    await new Promise<void>((resolve) => {
      closed.close(() => {
        resolve();
      });
    });
    const err = await http
      .send(
        {
          method: 'POST',
          url: `http://127.0.0.1:${String(address.port)}/x`,
          headers: {},
          body: {},
        },
        signal,
      )
      .catch((e: unknown) => e);
    expect(err).toMatchObject({ code: 'upstream_network', class: 'transient', notSent: true });
  });

  it('REQ-585: a name that does not resolve is marked not sent', async () => {
    const err = await http
      .send(
        { method: 'POST', url: 'http://relay-unresolved.invalid/x', headers: {}, body: {} },
        signal,
      )
      .catch((e: unknown) => e);
    expect(err).toMatchObject({ code: 'upstream_network', class: 'transient', notSent: true });
  });

  it('REQ-585: a connection dropped after the request was written is not marked not sent', async () => {
    const url = route('/drop', (req) => {
      req.socket.destroy();
    });
    const err = await http
      .send({ method: 'POST', url, headers: {}, body: { a: 1 } }, signal)
      .catch((e: unknown) => e);
    expect(err).toMatchObject({ code: 'upstream_network', class: 'transient', notSent: false });
  });

  it('REQ-585: several addresses count as not sent only when every one refused', () => {
    const all = new AggregateError([errno('ECONNREFUSED'), errno('ECONNREFUSED')]);
    expect(transportError(all, idle, idle)).toMatchObject({ notSent: true });
    const mixed = new AggregateError([errno('ECONNREFUSED'), errno('ECONNRESET')]);
    expect(transportError(mixed, idle, idle)).toMatchObject({ notSent: false });
    expect(transportError(new AggregateError([]), idle, idle)).toMatchObject({ notSent: false });
  });

  it('REQ-585: a reset, an unreachable route or a TLS failure is not proof', () => {
    for (const code of ['ECONNRESET', 'EHOSTUNREACH', 'EPIPE', 'ERR_TLS_CERT_ALTNAME_INVALID']) {
      expect(transportError(errno(code), idle, idle), code).toMatchObject({
        code: 'upstream_network',
        notSent: false,
      });
    }
  });

  it('REQ-585: a refusal after the call timed out reads as a timeout, never as proof', () => {
    const timedOut = AbortSignal.abort();
    expect(transportError(errno('ECONNREFUSED'), timedOut, idle)).toMatchObject({
      code: 'upstream_timeout',
      notSent: false,
    });
  });
});
