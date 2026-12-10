import { randomBytes } from 'node:crypto';
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  bucketKey,
  createDb,
  createPool,
  createRateLimitRepository,
  type RateLimitRepository,
} from '@relay/db';
import { createTestDatabase, type TestDatabase } from '../../../../../test/harness/test-db.js';

let db: TestDatabase;
let apiPool: pg.Pool;
let limits: RateLimitRepository;
const API_LOGIN = `relay_api_rate_${randomBytes(4).toString('hex')}`;
const API_PASSWORD = randomBytes(12).toString('hex');
const id = (): string => randomBytes(8).toString('hex');

beforeAll(async () => {
  db = await createTestDatabase();
  // As the api's own role, so the grants are what's tested.
  await db.pool.query(
    `CREATE ROLE ${API_LOGIN} LOGIN PASSWORD '${API_PASSWORD}' IN ROLE relay_api`,
  );
  const url = new URL(db.url);
  url.username = API_LOGIN;
  url.password = API_PASSWORD;
  apiPool = createPool(
    {
      connectionString: url.toString(),
      max: 8,
      applicationName: 'relay-api:test',
      statementTimeoutMs: 5_000,
      idleInTransactionTimeoutMs: 15_000,
    },
    { onIdleClientError: () => undefined },
  );
  limits = createRateLimitRepository(createDb(apiPool));
});
afterAll(async () => {
  await apiPool.end();
  await db.pool.query(`DROP ROLE IF EXISTS ${API_LOGIN}`);
  await db.drop();
});

describe('rate limit buckets', () => {
  it('REQ-260: hits count up in one window and report the seconds left', async () => {
    const ip = id();
    expect(await limits.hit('hook_ip', ip, 60)).toMatchObject({ hits: 1 });
    expect(await limits.hit('hook_ip', ip, 60)).toMatchObject({ hits: 2 });
    const third = await limits.hit('hook_ip', ip, 60);
    expect(third.hits).toBe(3);
    expect(third.windowLeftSeconds).toBeGreaterThanOrEqual(1);
    expect(third.windowLeftSeconds).toBeLessThanOrEqual(60);
  });

  it('REQ-260: a scope is part of the bucket, so the same id in two scopes counts apart', async () => {
    const same = id();
    await limits.hit('hook_ip', same, 60);
    await limits.hit('hook_ip', same, 60);
    expect((await limits.hit('api_key', same, 60)).hits).toBe(1);
    expect(bucketKey('hook_ip', same).equals(bucketKey('api_key', same))).toBe(false);
  });

  it('REQ-260: only the hash is stored, never the id as sent', async () => {
    const ip = `203.0.113.${String(Math.floor(Math.random() * 200))}-${id()}`;
    await limits.hit('hook_ip', ip, 60);
    const res = await db.pool.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM rate_limit_buckets
       WHERE bucket_sha256 = $1 AND scope = 'hook_ip'`,
      [bucketKey('hook_ip', ip)],
    );
    expect(res.rows[0]?.n).toBe(1);
    const cols = await db.pool.query<{ column_name: string }>(
      `SELECT column_name FROM information_schema.columns WHERE table_name = 'rate_limit_buckets'`,
    );
    expect(cols.rows.map((c) => c.column_name).sort()).toEqual([
      'bucket_sha256',
      'hits',
      'scope',
      'updated_at',
      'window_started_at',
    ]);
  });

  it('REQ-260: a hit after the window starts a new one at 1', async () => {
    const key = id();
    for (let i = 0; i < 4; i++) await limits.hit('api_key', key, 60);
    await db.pool.query(
      `UPDATE rate_limit_buckets SET window_started_at = now() - interval '61 seconds'
       WHERE bucket_sha256 = $1`,
      [bucketKey('api_key', key)],
    );
    expect(await limits.hit('api_key', key, 60)).toMatchObject({ hits: 1 });
    expect(await limits.hit('api_key', key, 60)).toMatchObject({ hits: 2 });
  });

  it('REQ-260: concurrent hits on one bucket are each counted once', async () => {
    const wf = id();
    const all = await Promise.all(
      Array.from({ length: 40 }, () => limits.hit('hook_workflow', wf, 60)),
    );
    expect(all.map((h) => h.hits).sort((a, b) => a - b)).toEqual(
      Array.from({ length: 40 }, (_, i) => i + 1),
    );
  });

  it('REQ-260: concurrent hits across an expired window start exactly one new window', async () => {
    const wf = id();
    for (let i = 0; i < 5; i++) await limits.hit('hook_workflow', wf, 60);
    await db.pool.query(
      `UPDATE rate_limit_buckets SET window_started_at = now() - interval '2 minutes'
       WHERE bucket_sha256 = $1`,
      [bucketKey('hook_workflow', wf)],
    );
    const all = await Promise.all(
      Array.from({ length: 10 }, () => limits.hit('hook_workflow', wf, 60)),
    );
    expect(all.map((h) => h.hits).sort((a, b) => a - b)).toEqual(
      Array.from({ length: 10 }, (_, i) => i + 1),
    );
  });

  it('REQ-260: the sweep deletes only buckets idle past the cutoff, in batches', async () => {
    const stale = [id(), id(), id()];
    const fresh = id();
    for (const s of stale) await limits.hit('hook_ip', s, 60);
    await limits.hit('hook_ip', fresh, 60);
    await db.pool.query(
      `UPDATE rate_limit_buckets SET updated_at = now() - interval '1 hour'
       WHERE bucket_sha256 = ANY($1)`,
      [stale.map((s) => bucketKey('hook_ip', s))],
    );
    let swept = 0;
    for (let i = 0; i < 10; i++) {
      const n = await limits.sweep(600, 2);
      expect(n).toBeLessThanOrEqual(2);
      swept += n;
      if (n === 0) break;
    }
    expect(swept).toBeGreaterThanOrEqual(3);
    const left = await db.pool.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM rate_limit_buckets WHERE bucket_sha256 = ANY($1)`,
      [[...stale, fresh].map((s) => bucketKey('hook_ip', s))],
    );
    expect(left.rows[0]?.n).toBe(1);
  });
});

describe('sign-up buckets', () => {
  it('REQ-724: sign-up attempts count per address and network over an hour', async () => {
    const ip = id();
    expect(await limits.hit('signup_ip', ip, 3_600)).toMatchObject({ hits: 1 });
    const second = await limits.hit('signup_ip', ip, 3_600);
    expect(second.hits).toBe(2);
    expect(second.windowLeftSeconds).toBeGreaterThan(3_500);
    expect((await limits.hit('signup_net', ip, 3_600)).hits).toBe(1);
  });

  it("REQ-724: the minute limiter's sweep keeps a sign-up bucket for two hours", async () => {
    const young = id();
    const old = id();
    const hook = id();
    await limits.hit('signup_ip', young, 3_600);
    await limits.hit('signup_net', old, 3_600);
    await limits.hit('hook_ip', hook, 60);
    await db.pool.query(
      `UPDATE rate_limit_buckets SET updated_at = now() - make_interval(secs => $2)
        WHERE bucket_sha256 = $1`,
      [bucketKey('signup_ip', young), 1_800],
    );
    await db.pool.query(
      `UPDATE rate_limit_buckets SET updated_at = now() - make_interval(secs => $2)
        WHERE bucket_sha256 = $1`,
      [bucketKey('signup_net', old), 7_300],
    );
    await db.pool.query(
      `UPDATE rate_limit_buckets SET updated_at = now() - interval '10 minutes'
        WHERE bucket_sha256 = $1`,
      [bucketKey('hook_ip', hook)],
    );
    await limits.sweep(120, 1_000);
    const left = await db.pool.query<{ scope: string }>(
      'SELECT scope FROM rate_limit_buckets WHERE bucket_sha256 = ANY($1)',
      [[bucketKey('signup_ip', young), bucketKey('signup_net', old), bucketKey('hook_ip', hook)]],
    );
    expect(left.rows.map((r) => r.scope)).toEqual(['signup_ip']);
  });

  it('REQ-724: the table refuses an unknown scope', async () => {
    await expect(
      db.pool.query(
        `INSERT INTO rate_limit_buckets (bucket_sha256, scope) VALUES ($1, 'signup_any')`,
        [randomBytes(32)],
      ),
    ).rejects.toThrow(/check constraint/);
  });
});

describe('session buckets', () => {
  it("REQ-787: the api role counts a signed-in user's requests in a session bucket apart from a key's", async () => {
    const user = id();
    expect(await limits.hit('session', user, 60)).toMatchObject({ hits: 1 });
    expect(await limits.hit('session', user, 60)).toMatchObject({ hits: 2 });
    expect(await limits.hit('api_key', user, 60)).toMatchObject({ hits: 1 });
    const stored = await db.pool.query<{ scope: string }>(
      'SELECT scope FROM rate_limit_buckets WHERE bucket_sha256 = $1',
      [bucketKey('session', user)],
    );
    expect(stored.rows).toEqual([{ scope: 'session' }]);
  });
});

describe('org buckets', () => {
  it("REQ-756: the api role counts an org's requests in an org bucket apart from a user's or a key's", async () => {
    const org = id();
    expect(await limits.hit('org', org, 60)).toMatchObject({ hits: 1 });
    expect(await limits.hit('org', org, 60)).toMatchObject({ hits: 2 });
    expect(await limits.hit('session', org, 60)).toMatchObject({ hits: 1 });
    const stored = await db.pool.query<{ scope: string }>(
      'SELECT scope FROM rate_limit_buckets WHERE bucket_sha256 = $1',
      [bucketKey('org', org)],
    );
    expect(stored.rows).toEqual([{ scope: 'org' }]);
  });
});
