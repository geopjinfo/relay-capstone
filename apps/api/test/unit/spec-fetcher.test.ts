import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { allowKey, createSsrfGuardedAgent } from '@relay/clients';
import { OPENAPI_IMPORT_LIMITS } from '@relay/openapi-import';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { SpecFetcher } from '../../src/services/integration-service.js';
import { createSpecFetcher } from '../../src/spec-fetcher.js';

// A real socket on loopback; the fetcher under test gets no guard except where a test adds it.
type Handler = (req: IncomingMessage, res: ServerResponse) => void;
const routes = new Map<string, Handler>();
let server: Server;
let base = '';

beforeAll(async () => {
  server = createServer((req, res) => {
    const handler = routes.get((req.url ?? '').split('?')[0] ?? '');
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
  return `${base}${path}?token=never-echo-this`;
}

/** Allowed through the guard to this test's own loopback port only, as a stand-in for a public host. */
const fetcher: SpecFetcher = (url) =>
  createSpecFetcher(
    createSsrfGuardedAgent({ allow: [allowKey('127.0.0.1', new URL(base).port, 'http:')] }),
    500,
  )(url);

describe('spec URL fetcher', () => {
  it('REQ-493: hands back the body text as sent, even when it is JSON', async () => {
    const body = '{ "openapi": "3.1.0",\n  "info": {} }';
    const url = route('/spec.json', (_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' }).end(body);
    });
    expect(await fetcher(url)).toEqual({ ok: true, text: body });
  });

  it('REQ-493: a redirect is refused, not followed', async () => {
    let followed = false;
    route('/target', (_req, res) => {
      followed = true;
      res.writeHead(200).end('{}');
    });
    const url = route('/moved', (_req, res) => {
      res.writeHead(302, { location: `${base}/target` }).end();
    });
    expect(await fetcher(url)).toMatchObject({ ok: false, code: 'fetch_redirected' });
    expect(followed).toBe(false);
  });

  it('REQ-493: a non-2xx answer is fetch_failed and the message names the status only', async () => {
    const url = route('/gone', (_req, res) => {
      res.writeHead(410).end('gone');
    });
    const result = await fetcher(url);
    expect(result).toEqual({
      ok: false,
      code: 'fetch_failed',
      message: 'the spec URL answered 410',
    });
  });

  it('REQ-493: a body over the importer cap is too_large, declared or streamed', async () => {
    const big = 'x'.repeat(OPENAPI_IMPORT_LIMITS.maxBytes + 1);
    const declared = route('/big', (_req, res) => {
      res.writeHead(200, { 'content-length': String(big.length) }).end(big);
    });
    const streamed = route('/big-chunked', (_req, res) => {
      res.writeHead(200);
      res.write(big.slice(0, 3_000_000));
      res.end(big.slice(3_000_000));
    });
    expect(await fetcher(declared)).toMatchObject({ ok: false, code: 'too_large' });
    expect(await fetcher(streamed)).toMatchObject({ ok: false, code: 'too_large' });
  });

  it('REQ-493: a URL that never answers ends as fetch_timeout', async () => {
    const url = route('/hang', () => undefined);
    expect(await fetcher(url)).toMatchObject({ ok: false, code: 'fetch_timeout' });
  });

  it('REQ-493: through the SSRF guard a loopback URL is destination_blocked and nothing is sent', async () => {
    let reached = false;
    const url = route('/private', (_req, res) => {
      reached = true;
      res.writeHead(200).end('{}');
    });
    const guarded = createSpecFetcher(createSsrfGuardedAgent({ allow: [] }), 500);
    const result = await guarded(url);
    expect(result).toMatchObject({ ok: false, code: 'destination_blocked' });
    expect(reached).toBe(false);
    expect(JSON.stringify(result)).not.toContain('never-echo-this');
  });

  it('REQ-493: a host name that resolves to loopback is blocked at the lookup, not only an IP literal', async () => {
    let reached = false;
    route('/by-name', (_req, res) => {
      reached = true;
      res.writeHead(200).end('{}');
    });
    const guarded = createSpecFetcher(createSsrfGuardedAgent({ allow: [] }), 500);
    const url = `http://localhost:${new URL(base).port}/by-name`;
    expect(await guarded(url)).toMatchObject({ ok: false, code: 'destination_blocked' });
    expect(reached).toBe(false);
  });
});
