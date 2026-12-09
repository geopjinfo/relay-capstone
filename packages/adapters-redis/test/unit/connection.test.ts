import { createServer } from 'node:net';
import { describe, expect, it, vi } from 'vitest';
import { closeRedis, openRedis } from '../../src/connection.js';

/** A loopback port nothing listens on, so every connect is refused at once. */
function refusedPort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      server.close(() => {
        if (typeof address === 'object' && address !== null) resolve(address.port);
        else reject(new Error('no port'));
      });
    });
  });
}

describe('Redis connection', () => {
  it('REQ-587: closing while Redis is down reports nothing more, though the pending connect fails', async () => {
    const errors: unknown[] = [];
    const client = openRedis({
      url: `redis://127.0.0.1:${String(await refusedPort())}`,
      name: 'relay-test-closing',
      onError: (err) => errors.push(err),
    });
    // At least one refused attempt, so the client sits in its reconnect backoff.
    await vi.waitFor(() => {
      expect(errors.length).toBeGreaterThan(0);
    });
    const before = errors.length;
    closeRedis(client);
    await new Promise((r) => setTimeout(r, 300));
    expect(errors).toHaveLength(before);
    expect(client.isOpen).toBe(false);
  });
});
