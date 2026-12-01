import { createServer, type IncomingHttpHeaders, type Server } from 'node:http';
import { afterEach, describe, expect, it } from 'vitest';
import { createRelayAuthClient } from '../../src/clients/relay-auth-client.js';

let server: Server | undefined;
const reasons: string[] = [];
const note = (r: string): void => {
  reasons.push(r);
};
afterEach(async () => {
  const s = server;
  server = undefined;
  if (s !== undefined) await new Promise((r) => s.close(r));
});

async function relayAnswering(status: number, delayMs = 0, headers: Record<string, string> = {}) {
  const seen: { url: string | undefined; headers: IncomingHttpHeaders }[] = [];
  server = createServer((req, res) => {
    seen.push({ url: req.url, headers: req.headers });
    setTimeout(() => {
      res
        .writeHead(status, { 'content-type': 'application/json', ...headers })
        .end('{"workflows":[]}');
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
    const client = createRelayAuthClient({
      baseUrl: r.baseUrl,
      timeoutMs: 1_000,
      onUnavailable: note,
    });
    expect(await client.check('tok')).toBe('allowed');
    expect(r.seen[0]?.url).toBe('/workflows?limit=1');
    expect(r.seen[0]?.headers.authorization).toBe('Bearer tok');
  });

  it.each([
    [401, 'denied'],
    [403, 'denied'],
    [500, 'unavailable'],
    [429, 'unavailable'],
  ])('REQ-541: Relay %i means %s', async (status, verdict) => {
    const r = await relayAnswering(status);
    expect(
      await createRelayAuthClient({
        baseUrl: r.baseUrl,
        timeoutMs: 1_000,
        onUnavailable: note,
      }).check('t'),
    ).toBe(verdict);
  });

  it('REQ-541: a slow or unreachable Relay is unavailable, never allowed', async () => {
    reasons.length = 0;
    const slow = await relayAnswering(200, 500);
    expect(
      await createRelayAuthClient({
        baseUrl: slow.baseUrl,
        timeoutMs: 100,
        onUnavailable: note,
      }).check('t'),
    ).toBe('unavailable');
    expect(
      await createRelayAuthClient({
        baseUrl: 'http://127.0.0.1:1',
        timeoutMs: 500,
        onUnavailable: note,
      }).check('t'),
    ).toBe('unavailable');
    expect(reasons[0]).toBe('timeout');
    expect(reasons[1]).toMatch(/^request failed: /);
  });

  it('REQ-541: never follows a redirect, and says why Relay was unavailable', async () => {
    reasons.length = 0;
    // Back to the same server: following the redirect would show up as a second request.
    const r = await relayAnswering(302, 0, { location: '/workflows?again=1' });
    expect(
      await createRelayAuthClient({
        baseUrl: r.baseUrl,
        timeoutMs: 1_000,
        onUnavailable: note,
      }).check('t'),
    ).toBe('unavailable');
    expect(r.seen.map((x) => x.url)).toEqual(['/workflows?limit=1']);
    const down = await relayAnswering(500);
    await createRelayAuthClient({
      baseUrl: down.baseUrl,
      timeoutMs: 1_000,
      onUnavailable: note,
    }).check('t');
    expect(reasons[0]).toMatch(/^request failed: /);
    expect(reasons[1]).toBe('relay answered 500');
    expect(reasons.join(' ')).not.toContain('Bearer');
  });
});
