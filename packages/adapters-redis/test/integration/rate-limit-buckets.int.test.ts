import { createServer } from 'node:net';
import { getContainerRuntimeClient } from 'testcontainers';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { startValkey, type Valkey } from '../../../../test/harness/valkey.js';
import { closeRedis, openRedis, type RedisConnection } from '../../src/connection.js';
import {
  createRedisRateLimitBuckets,
  DEFAULT_COMMAND_TIMEOUT_MS,
  redisBucketKey,
} from '../../src/rate-limit-buckets.js';

function freePort(): Promise<number> {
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

/** Docker's refusal when a host port was taken between choosing it and starting on it. */
const portTaken = (err: unknown) =>
  err instanceof Error && /port is already allocated|address already in use/i.test(err.message);

let valkey: Valkey;
let client: RedisConnection;

beforeAll(async () => {
  valkey = await startValkey();
  client = openRedis({ url: valkey.url, name: 'relay-test', onError: () => undefined });
  await vi.waitFor(() => {
    expect(client.isReady).toBe(true);
  });
}, 120_000);

afterAll(async () => {
  closeRedis(client);
  await valkey.stop();
});

describe('Redis rate limit buckets', () => {
  it('REQ-587: counts hits in one window that starts at the first hit', async () => {
    const buckets = createRedisRateLimitBuckets(client);
    expect(await buckets.hit('api_key', 'first', 60)).toEqual({ hits: 1, windowLeftSeconds: 60 });
    expect(await buckets.hit('api_key', 'first', 60)).toEqual({ hits: 2, windowLeftSeconds: 60 });
    expect(await buckets.hit('hook_ip', 'first', 60)).toEqual({ hits: 1, windowLeftSeconds: 60 });
  });

  it('REQ-587: replicas share the count and the first hit after expiry starts a new window', async () => {
    const one = createRedisRateLimitBuckets(client);
    const two = createRedisRateLimitBuckets(client);
    const hits = await Promise.all([
      one.hit('api_key', 'shared', 60),
      two.hit('api_key', 'shared', 60),
      one.hit('api_key', 'shared', 60),
    ]);
    expect(hits.map((h) => h.hits).sort()).toEqual([1, 2, 3]);

    await client.pExpire(redisBucketKey('api_key', 'shared'), 4_200);
    expect(await two.hit('api_key', 'shared', 60)).toEqual({ hits: 4, windowLeftSeconds: 5 });
    await client.pExpire(redisBucketKey('api_key', 'shared'), 0);
    expect(await one.hit('api_key', 'shared', 60)).toEqual({ hits: 1, windowLeftSeconds: 60 });
  });

  it('REQ-587: keys hold a hash of the scope and id, never the client address, and expire', async () => {
    const buckets = createRedisRateLimitBuckets(client, { keyPrefix: 'relay:rl:hash:' });
    await buckets.hit('hook_ip', '198.51.100.7', 60);
    const keys = await client.keys('relay:rl:hash:*');
    expect(keys).toEqual([redisBucketKey('hook_ip', '198.51.100.7', 'relay:rl:hash:')]);
    expect(keys[0]).toMatch(/^relay:rl:hash:[0-9a-f]{64}$/);
    expect(await client.pTTL(keys[0] ?? '')).toBeGreaterThan(59_000);
    expect(await buckets.sweep(120, 500)).toBe(0);
  });

  it('REQ-587: a bucket left without a TTL gets the window again instead of counting forever', async () => {
    const buckets = createRedisRateLimitBuckets(client);
    const key = redisBucketKey('api_key', 'no-ttl');
    await client.set(key, '41');
    expect(await buckets.hit('api_key', 'no-ttl', 60)).toEqual({ hits: 42, windowLeftSeconds: 60 });
    expect(await client.pTTL(key)).toBeGreaterThan(59_000);
  });

  it('REQ-587: an unreachable server fails the hit at once instead of queueing it', async () => {
    const errors: unknown[] = [];
    const offline = openRedis({
      url: 'redis://127.0.0.1:1',
      name: 'relay-test-offline',
      connectTimeoutMs: 200,
      onError: (err) => errors.push(err),
    });
    try {
      const started = Date.now();
      await expect(createRedisRateLimitBuckets(offline).hit('api_key', 'x', 60)).rejects.toThrow();
      expect(Date.now() - started).toBeLessThan(1_000);
      await vi.waitFor(() => {
        expect(errors.length).toBeGreaterThan(0);
      });
    } finally {
      closeRedis(offline);
    }
  });

  it('REQ-587: a hung server costs one command timeout', async () => {
    const paused = openRedis({
      url: valkey.url,
      name: 'relay-test-paused',
      onError: () => undefined,
    });
    await vi.waitFor(() => {
      expect(paused.isReady).toBe(true);
    });
    const buckets = createRedisRateLimitBuckets(paused, { commandTimeoutMs: 100 });
    await client.sendCommand(['CLIENT', 'PAUSE', '600', 'ALL']);
    try {
      const started = Date.now();
      await expect(buckets.hit('api_key', 'hung', 60)).rejects.toThrow();
      expect(Date.now() - started).toBeLessThan(500);
    } finally {
      closeRedis(paused);
    }
  });

  it('REQ-587: a client opened while Redis is down uses it once it starts', async () => {
    // The Docker host, which isn't loopback when the tests talk to a remote daemon.
    const host = (await getContainerRuntimeClient()).info.containerRuntime.host;
    let early: RedisConnection | undefined;
    let late: Valkey | undefined;
    try {
      // The port is chosen before Valkey starts on it, and something else can take it in between.
      // freePort checks this machine; on a remote Docker host the retry covers a port taken there.
      for (let attempt = 1; late === undefined; attempt += 1) {
        const port = await freePort();
        early = openRedis({
          url: `redis://${host}:${String(port)}`,
          name: 'relay-test-early',
          onError: () => undefined,
        });
        await expect(
          createRedisRateLimitBuckets(early).hit('api_key', 'early', 60),
        ).rejects.toThrow();
        try {
          late = await startValkey(port);
        } catch (err) {
          closeRedis(early);
          early = undefined;
          if (!portTaken(err) || attempt === 3) throw err;
        }
      }
      if (early === undefined) throw new Error('no client was opened before Valkey');
      const buckets = createRedisRateLimitBuckets(early);
      await vi.waitFor(
        async () => {
          expect(await buckets.hit('api_key', 'early', 60)).toMatchObject({
            windowLeftSeconds: 60,
          });
        },
        { timeout: 15_000, interval: 200 },
      );
    } finally {
      if (early !== undefined) closeRedis(early);
      await late?.stop();
    }
  }, 120_000);

  it('REQ-587: with no option, a hung server is given up after about 250 ms', async () => {
    const paused = openRedis({
      url: valkey.url,
      name: 'relay-test-paused-default',
      onError: () => undefined,
    });
    await vi.waitFor(() => {
      expect(paused.isReady).toBe(true);
    });
    const buckets = createRedisRateLimitBuckets(paused);
    await client.sendCommand(['CLIENT', 'PAUSE', '800', 'ALL']);
    try {
      const started = Date.now();
      await expect(buckets.hit('api_key', 'hung-default', 60)).rejects.toThrow();
      const took = Date.now() - started;
      expect(took).toBeGreaterThanOrEqual(DEFAULT_COMMAND_TIMEOUT_MS - 20);
      expect(took).toBeLessThan(1_000);
    } finally {
      closeRedis(paused);
      // The pause outlasts the check; end it so a later test meets a live server.
      await client.sendCommand(['CLIENT', 'UNPAUSE']);
    }
  });

  it('REQ-587: a check gives up after 250 ms by default', () => {
    expect(DEFAULT_COMMAND_TIMEOUT_MS).toBe(250);
  });
});
