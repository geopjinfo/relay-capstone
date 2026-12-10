import { createServer, type Server } from 'node:http';
import { Agent } from 'undici';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createGuardedFetch } from '../../src/http/guarded-fetch.js';
import { createSsrfGuardedAgent } from '../../src/http/ssrf-guard.js';

let server: Server;
let base: string;
const open = new Agent();

beforeAll(async () => {
  server = createServer((req, res) => {
    let body = '';
    req.on('data', (c: Buffer) => (body += c.toString('utf8')));
    req.on('end', () => {
      if (req.url === '/moved') {
        res.writeHead(302, { location: '/elsewhere' });
        res.end();
        return;
      }
      if (req.url === '/big') {
        res.end('x'.repeat(2_000));
        return;
      }
      res.setHeader('content-type', 'application/json');
      res.setHeader('set-cookie', ['a=1', 'b=2']);
      res.end(JSON.stringify({ method: req.method, body, type: req.headers['content-type'] }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('test server has no port');
  base = `http://127.0.0.1:${String(address.port)}`;
});

afterAll(async () => {
  await open.close();
  await new Promise<void>((resolve) =>
    server.close(() => {
      resolve();
    }),
  );
});

describe('guarded fetch for an org provider (REQ-736)', () => {
  it('REQ-736: sends a form body and hands back a fetch Response with every header', async () => {
    const fetch = createGuardedFetch({ dispatcher: open, timeoutMs: 2_000, maxBytes: 10_000 });
    const res = await fetch(`${base}/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ code: 'abc' }),
    });
    expect(res).toBeInstanceOf(Response);
    expect(res.status).toBe(200);
    expect(res.headers.get('set-cookie')).toBe('a=1, b=2');
    expect(await res.json()).toEqual({
      method: 'POST',
      body: 'code=abc',
      type: 'application/x-www-form-urlencoded',
    });
  });

  it('REQ-736: returns a redirect as it is and fails a body past the cap', async () => {
    const fetch = createGuardedFetch({ dispatcher: open, timeoutMs: 2_000, maxBytes: 1_000 });
    const moved = await fetch(`${base}/moved`, { method: 'GET', headers: {} });
    expect(moved.status).toBe(302);
    expect(moved.headers.get('location')).toBe('/elsewhere');
    await expect(fetch(`${base}/big`, { method: 'GET', headers: {} })).rejects.toThrow(
      /over 1000 bytes/,
    );
    await expect(fetch(`${base}/x`, { method: 'DELETE', headers: {} })).rejects.toThrow(/not sent/);
  });

  it('REQ-736: through the SSRF guard a loopback provider is refused before any request', async () => {
    const guarded = createSsrfGuardedAgent({ allow: [] });
    try {
      const fetch = createGuardedFetch({ dispatcher: guarded, timeoutMs: 2_000, maxBytes: 1_000 });
      await expect(fetch(`${base}/token`, { method: 'GET', headers: {} })).rejects.toThrow();
    } finally {
      await guarded.close();
    }
  });
});
