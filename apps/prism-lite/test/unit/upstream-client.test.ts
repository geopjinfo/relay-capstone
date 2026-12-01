import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createUpstreamClient } from '../../src/clients/upstream-client.js';
import type { UpstreamCall } from '../../src/services/ports.js';

type Handler = (req: IncomingMessage, body: string, res: ServerResponse) => void;
let handler: Handler = (_q, _b, res) => res.end();
let server: Server;
let base: string;

beforeAll(async () => {
  server = createServer((req, res) => {
    let body = '';
    req.on('data', (c: Buffer) => (body += c.toString('utf8')));
    req.on('end', () => {
      handler(req, body, res);
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const addr: AddressInfo | string | null = server.address();
  if (addr === null || typeof addr === 'string') throw new Error('no port');
  base = `http://127.0.0.1:${String(addr.port)}/v1`;
});
afterAll(async () => {
  server.closeAllConnections();
  await new Promise((r) => server.close(r));
});

const client = () =>
  createUpstreamClient({ baseUrls: { alpha: base }, apiKey: 'up-key', maxResponseBytes: 1_000 });

const CALL: UpstreamCall = {
  target: { provider: 'alpha', model: 'alpha-small' },
  body: { messages: [{ role: 'user', content: 'hi' }], model: 'fast', max_tokens: 5 },
  timeoutMs: 500,
};

const json =
  (status: number, body: unknown): Handler =>
  (_q, _b, res) => {
    res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body));
  };

describe('upstream client', () => {
  it('REQ-276: a redirect is never followed, so the key never goes elsewhere', async () => {
    let hits = 0;
    handler = (req, _b, res) => {
      hits += 1;
      if (req.url === '/v1/chat/completions') {
        res.writeHead(307, { location: `${base}/elsewhere` }).end();
        return;
      }
      res.writeHead(200).end('{}');
    };
    const r = await client().call(CALL);
    expect(r).toMatchObject({ kind: 'failed', failure: 'unavailable' });
    expect(hits).toBe(1);
  });

  it('REQ-125: posts the target model with its own key and reads usage', async () => {
    let seen: { auth?: string | undefined; body?: unknown; path?: string | undefined } = {};
    handler = (req, body, res) => {
      seen = { auth: req.headers.authorization, body: JSON.parse(body), path: req.url };
      json(200, { choices: [], usage: { prompt_tokens: 3, completion_tokens: 4 } })(req, body, res);
    };
    const r = await client().call(CALL);
    expect(r).toMatchObject({ kind: 'ok', usage: { prompt: 3, completion: 4 } });
    expect(seen.path).toBe('/v1/chat/completions');
    expect(seen.auth).toBe('Bearer up-key');
    expect(seen.body).toMatchObject({ model: 'alpha-small', max_tokens: 5 });
  });

  it.each([
    ['missing', undefined],
    ['a string', { prompt_tokens: 'x', completion_tokens: 1 }],
    ['a fraction', { prompt_tokens: 1.5, completion_tokens: 1 }],
    ['negative', { prompt_tokens: 3, completion_tokens: -4 }],
    ['half there', { prompt_tokens: 3 }],
  ])(
    'REQ-126: usage that is %s is no usage, never a zero or negative charge',
    async (_n, usage) => {
      handler = json(200, { choices: [], ...(usage === undefined ? {} : { usage }) });
      const r = await client().call(CALL);
      expect(r.kind).toBe('ok');
      expect(r.kind === 'ok' ? r.usage : 'failed').toBeUndefined();
    },
  );

  it.each([
    [429, 'rate_limited'],
    [408, 'timeout'],
    [500, 'unavailable'],
    [503, 'unavailable'],
    [400, 'rejected'],
    [401, 'rejected'],
    [404, 'rejected'],
  ])('REQ-125: a %i is %s', async (status, failure) => {
    handler = json(status, { error: { message: 'no' } });
    expect(await client().call(CALL)).toMatchObject({ kind: 'failed', failure, status });
  });

  it.each([
    ['not JSON', (_q: IncomingMessage, _b: string, res: ServerResponse) => res.end('<html>')],
    ['an array', json(200, [1, 2])],
    ['too large', json(200, { pad: 'x'.repeat(2_000) })],
  ])('REQ-125: a 200 that is %s fails over as unavailable', async (_n, h) => {
    handler = h;
    expect(await client().call(CALL)).toMatchObject({ kind: 'failed', failure: 'unavailable' });
  });

  it('REQ-128: a provider slower than the attempt timeout is a timeout', async () => {
    handler = (_q, _b, res) => {
      setTimeout(() => res.end('{}'), 1_000).unref();
    };
    const started = performance.now();
    expect(await client().call({ ...CALL, timeoutMs: 100.7 })).toMatchObject({
      failure: 'timeout',
    });
    expect(performance.now() - started).toBeLessThan(800);
  });

  it('REQ-128: a reply that stalls mid-body also times out', async () => {
    handler = (_q, _b, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.write('{"choices":');
    };
    expect(await client().call({ ...CALL, timeoutMs: 150 })).toMatchObject({ failure: 'timeout' });
  });

  it('REQ-125: an unknown provider or a closed port never throws', async () => {
    const c = createUpstreamClient({
      baseUrls: { alpha: 'http://127.0.0.1:1/v1' },
      apiKey: 'k',
      maxResponseBytes: 100,
    });
    expect(await c.call({ ...CALL, target: { provider: 'gamma', model: 'x' } })).toMatchObject({
      failure: 'rejected',
    });
    expect(await c.call(CALL)).toMatchObject({ failure: 'unavailable' });
  });
});
