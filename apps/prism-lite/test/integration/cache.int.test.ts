import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  createCacheRepository,
  type CacheRepository,
} from '../../src/repositories/cache-repository.js';
import { createRequestRepository } from '../../src/repositories/request-repository.js';
import type { CachedReply } from '../../src/services/ports.js';
import { createPrismDb, type PrismDb } from '../support/prism-db.js';

let db: PrismDb;
let cache: CacheRepository;
let k1: string;
let k2: string;

beforeAll(async () => {
  db = await createPrismDb();
  cache = createCacheRepository(db.pool);
  k1 = (await db.seedKey('pk_cache_one_' + 'a'.repeat(32))).id;
  k2 = (await db.seedKey('pk_cache_two_' + 'b'.repeat(32))).id;
}, 60_000);
afterAll(async () => {
  await db.drop();
});

const entry = (entryHash: string, keyId: string, content = 'cached'): CachedReply => ({
  entryHash,
  keyId,
  provider: 'alpha',
  model: 'alpha-small',
  body: { choices: [{ index: 0, message: { role: 'assistant', content } }] },
  promptTokens: 10,
  completionTokens: 5,
});

describe('prism cache repository', () => {
  it('REQ-280: stores an answer for its key only, and a put on the same hash replaces it', async () => {
    const h = 'a'.repeat(64);
    await cache.put(entry(h, k1), 60_000);
    expect(await cache.get(h, k1)).toEqual(entry(h, k1));
    expect(await cache.get(h, k2)).toBeUndefined();
    await cache.put(entry(h, k1, 'newer'), 60_000);
    expect((await cache.get(h, k1))?.body).toEqual(entry(h, k1, 'newer').body);
  });

  it('REQ-570: an entry keeps the route version that answered it, and one without reads back without', async () => {
    const h = 'f'.repeat(64);
    await cache.put({ ...entry(h, k1), routeVersion: 3 }, 60_000);
    expect(await cache.get(h, k1)).toEqual({ ...entry(h, k1), routeVersion: 3 });
    await cache.put(entry(h, k1), 60_000);
    expect(await cache.get(h, k1)).toEqual(entry(h, k1));
  });

  it('REQ-280: an expired entry is never served, and the purge deletes only expired entries in batches', async () => {
    await cache.put(entry('b'.repeat(64), k1), 60_000);
    for (const c of ['c', 'd', 'e']) await cache.put(entry(c.repeat(64), k1), 1);
    await new Promise((r) => setTimeout(r, 20));
    expect(await cache.get('c'.repeat(64), k1)).toBeUndefined();
    expect(await cache.purge(2)).toBe(2);
    expect(await cache.purge(10)).toBe(1);
    expect(await cache.purge(10)).toBe(0);
    expect(await cache.get('b'.repeat(64), k1)).toBeDefined();
  });

  it('REQ-570: the request log records a replayed answer', async () => {
    const requests = createRequestRepository(db.pool);
    await requests.write({
      workspaceId: null,
      id: 'req-replay-1',
      keyId: k1,
      alias: 'fast',
      provider: 'alpha',
      model: 'alpha-small',
      status: 200,
      errorCode: null,
      promptTokens: 10,
      completionTokens: 5,
      costMicros: 0n,
      fallback: false,
      latencyMs: 1,
      idempotencyKey: 'run-1:3',
      traceId: null,
      otelTraceId: null,
      cacheHit: false,
      cache: 'bypass',
      routeReason: null,
      attempts: 0,
      chargedMicros: 0n,
      chargeStatus: 'none',
      replayed: true,
    });
    const [row] = await requests.search({ runId: 'run-1', stepSeq: 3, limit: 5 });
    expect(row).toMatchObject({ id: 'req-replay-1', replayed: true, cacheHit: false });
  });

  it('REQ-280: the request log records a cache hit', async () => {
    await createRequestRepository(db.pool).write({
      workspaceId: null,
      id: 'req-cache-1',
      keyId: k1,
      alias: 'fast',
      provider: 'alpha',
      model: 'alpha-small',
      status: 200,
      errorCode: null,
      promptTokens: 10,
      completionTokens: 5,
      costMicros: 0n,
      fallback: false,
      latencyMs: 1,
      idempotencyKey: 'run-1:2',
      traceId: null,
      otelTraceId: null,
      cacheHit: true,
      cache: 'hit',
      routeReason: null,
      attempts: 0,
      chargedMicros: 0n,
      chargeStatus: 'none',
      replayed: false,
    });
    const row = await db.pool.query<{
      cache_hit: boolean;
      cost_micros: string;
      cache: string;
      attempts: number;
      charged_micros: string;
      charge_status: string;
    }>(
      `SELECT cache_hit, cost_micros::text, cache, attempts, charged_micros::text, charge_status
       FROM prism.requests WHERE id = 'req-cache-1'`,
    );
    expect(row.rows[0]).toEqual({
      cache_hit: true,
      cost_micros: '0',
      cache: 'hit',
      attempts: 0,
      charged_micros: '0',
      charge_status: 'none',
    });
  });
});
