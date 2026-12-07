import { createServer, type Server } from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createBotFrameworkFetch } from '../../src/wiring.js';

let server: Server;
let base = '';

beforeAll(async () => {
  server = createServer((req, res) => {
    if (req.url === '/keys') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ keys: [] }));
    } else if (req.url === '/huge') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ keys: ['x'.repeat(300 * 1024)] }));
    } else if (req.url === '/moved') {
      res.writeHead(302, { location: '/keys' });
      res.end();
    } else {
      res.writeHead(500);
      res.end();
    }
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  if (addr === null || typeof addr === 'string') throw new Error('no port');
  base = `http://127.0.0.1:${String(addr.port)}`;
});

afterAll(async () => {
  await new Promise<void>((resolve) => {
    server.close(() => {
      resolve();
    });
  });
});

describe('Bot Framework key fetch (REQ-462)', () => {
  const get = createBotFrameworkFetch(undefined);
  const signal = (): AbortSignal => AbortSignal.timeout(5_000);

  it('REQ-462: a 200 JSON answer comes back parsed', async () => {
    expect(await get(`${base}/keys`, signal())).toEqual({ keys: [] });
  });

  it('REQ-462: an error status, a redirect or an answer over the cap is refused', async () => {
    await expect(get(`${base}/broken`, signal())).rejects.toThrow(/no usable JSON/);
    await expect(get(`${base}/moved`, signal())).rejects.toThrow(/no usable JSON/);
    await expect(get(`${base}/huge`, signal())).rejects.toThrow(/no usable JSON/);
  });
});
