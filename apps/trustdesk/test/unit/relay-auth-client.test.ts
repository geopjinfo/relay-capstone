import { createServer, type IncomingHttpHeaders, type Server } from 'node:http';
import { afterEach, describe, expect, it } from 'vitest';
import { createRelayAuthClient } from '../../src/clients/relay-auth-client.js';

let server: Server | undefined;
afterEach(async () => {
  const s = server;
  server = undefined;
  if (s !== undefined) await new Promise((r) => s.close(r));
});

async function relayAnswering(status: number, delayMs = 0) {
  const seen: { url: string | undefined; headers: IncomingHttpHeaders }[] = [];
  server = createServer((req, res) => {
    seen.push({ url: req.url, headers: req.headers });
    setTimeout(() => {
      res.writeHead(status, { 'content-type': 'application/json' }).end('{"workflows":[]}');
    }, delayMs);
  });
  const s = server;
  await new Promise<void>((r) => s.listen(0, '127.0.0.1', r));
  const addr = s.address();
  if (addr === null || typeof addr === 'string') throw new Error('no port');
  const { port } = addr;
  return { baseUrl: `http://127.0.0.1:${String(port)}`, seen };
}

describe('relay auth client', () => {
  it('REQ-541: asks Relay with the bearer and allows on 200', async () => {
    const r = await relayAnswering(200);
    const client = createRelayAuthClient({ baseUrl: r.baseUrl, timeoutMs: 1_000 });
    expect(await client.check('tok')).toBe('allowed');
    expect(r.seen[0]?.url).toBe('/workflows');
    expect(r.seen[0]?.headers.authorization).toBe('Bearer tok');
  });

  it.each([
    [401, 'denied'],
    [403, 'denied'],
    [500, 'unavailable'],
    [429, 'unavailable'],
  ])('REQ-541: Relay %i means %s', async (status, verdict) => {
    const r = await relayAnswering(status);
    expect(await createRelayAuthClient({ baseUrl: r.baseUrl, timeoutMs: 1_000 }).check('t')).toBe(
      verdict,
    );
  });

  it('REQ-541: a slow or unreachable Relay is unavailable, never allowed', async () => {
    const slow = await relayAnswering(200, 500);
    expect(await createRelayAuthClient({ baseUrl: slow.baseUrl, timeoutMs: 100 }).check('t')).toBe(
      'unavailable',
    );
    expect(
      await createRelayAuthClient({ baseUrl: 'http://127.0.0.1:1', timeoutMs: 500 }).check('t'),
    ).toBe('unavailable');
  });
});
