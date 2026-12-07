import { createServer, type Server } from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { SEND_EMAIL_ATTACHMENT_BYTES_MAX, type OutboundRequest } from '@relay/engine';
import { attachmentHttpClient, guardedDispatcher } from '../../src/compose.js';
import { loadWorkerConfig } from '../../src/config.js';

// REQ-463: the client the worker fetches attachments with, as compose builds it.
const BASE = {
  DATABASE_URL: 'postgres://relay:relay@localhost:5432/relay',
  AI_MODEL: 'alpha-small',
  AI_API_KEY: 'mock-key',
  RELAY_PROFILE: 'production',
};
const signal = new AbortController().signal;
let server: Server;
let port = 0;

beforeAll(async () => {
  server = createServer((req, res) => {
    if (req.url === '/moved') {
      res.writeHead(302, { location: 'http://169.254.169.254/latest/meta-data' }).end();
    } else if (req.url === '/down') {
      res.writeHead(503, { 'content-type': 'text/plain' }).end('try later');
    } else if (req.url === '/big') {
      res.writeHead(200).end(Buffer.alloc(SEND_EMAIL_ATTACHMENT_BYTES_MAX + 1));
    } else {
      res
        .writeHead(200, { 'content-type': 'application/pdf' })
        .end(Buffer.alloc(2 * 1024 * 1024, 7));
    }
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('no port');
  port = address.port;
});
afterAll(async () => {
  await new Promise((resolve) => server.close(resolve));
});

function client(allow: boolean) {
  const config = loadWorkerConfig({
    ...BASE,
    ...(allow ? { RELAY_SSRF_ALLOWLIST: `127.0.0.1:${String(port)}` } : {}),
  });
  const guard = guardedDispatcher(config);
  return { http: attachmentHttpClient(config, guard), close: () => guard?.close() };
}

const get = (path: string): OutboundRequest => ({
  method: 'GET',
  url: `http://127.0.0.1:${String(port)}${path}`,
  headers: {},
  binary: true,
});

describe('attachment client (REQ-463)', () => {
  it('REQ-463: goes through the SSRF guard, so a private address is refused before connecting', async () => {
    const { http, close } = client(false);
    await expect(http.send(get('/file.pdf'), signal)).rejects.toMatchObject({
      code: 'destination_blocked',
      class: 'permanent',
    });
    await close();
  });

  it('REQ-463: takes a file past the shared 1 MiB cap, up to the 10 MiB budget and not past it', async () => {
    const { http, close } = client(true);
    const res = await http.send(get('/file.pdf'), signal);
    expect(res.body instanceof Uint8Array && res.body.byteLength).toBe(2 * 1024 * 1024);
    await expect(http.send(get('/big'), signal)).rejects.toMatchObject({
      code: 'response_too_large',
      class: 'permanent',
    });
    await close();
  });

  it('REQ-463: follows no redirect, and a 5xx stays transient', async () => {
    const { http, close } = client(true);
    await expect(http.send(get('/moved'), signal)).rejects.toMatchObject({
      code: 'upstream_http',
      class: 'permanent',
      status: 302,
    });
    await expect(http.send(get('/down'), signal)).rejects.toMatchObject({
      code: 'upstream_http',
      class: 'transient',
      status: 503,
    });
    await close();
  });
});
