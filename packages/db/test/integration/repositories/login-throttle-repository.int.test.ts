import { createHash, randomBytes } from 'node:crypto';
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  createDb,
  createLoginThrottleRepository,
  createPool,
  type LoginThrottlePolicy,
  type LoginThrottleRepository,
} from '@relay/db';
import { createTestDatabase, type TestDatabase } from '../../../../../test/harness/test-db.js';

let db: TestDatabase;
let apiPool: pg.Pool;
let throttle: LoginThrottleRepository;
const API_LOGIN = `relay_api_login_${randomBytes(4).toString('hex')}`;
const API_PASSWORD = randomBytes(12).toString('hex');

const POLICY: LoginThrottlePolicy = {
  windowSeconds: 900,
  maxAttempts: 10,
  maxFailures: 5,
  lockSeconds: 900,
};
const account = (): Buffer => createHash('sha256').update(randomBytes(16).toString('hex')).digest();

async function row(key: Buffer) {
  const res = await db.pool.query<{ attempts: number; failures: number; locked: boolean }>(
    `SELECT attempts, failures, coalesce(locked_until > now(), false) AS locked
     FROM login_throttle WHERE account_sha256 = $1`,
    [key],
  );
  return res.rows[0];
}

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
      max: 4,
      applicationName: 'relay-api:test',
      statementTimeoutMs: 5_000,
      idleInTransactionTimeoutMs: 15_000,
    },
    { onIdleClientError: () => undefined },
  );
  throttle = createLoginThrottleRepository(createDb(apiPool));
});
afterAll(async () => {
  await apiPool.end();
  await db.pool.query(`DROP ROLE IF EXISTS ${API_LOGIN}`);
  await db.drop();
});

describe('login throttle', () => {
  it('REQ-216: the table is UNLOGGED and holds no email, only a 32-byte hash', async () => {
    const res = await db.pool.query<{ relpersistence: string }>(
      `SELECT relpersistence FROM pg_class WHERE relname = 'login_throttle'`,
    );
    expect(res.rows).toEqual([{ relpersistence: 'u' }]);
    await expect(
      db.pool.query(`INSERT INTO login_throttle (account_sha256) VALUES ('\\x00')`),
    ).rejects.toThrow(/check constraint/);
  });

  it('REQ-216: the fifth failure in a window locks the account, and a locked attempt is refused', async () => {
    const key = account();
    for (let i = 1; i <= 4; i += 1) {
      expect(await throttle.admit(key, POLICY)).toEqual({ allowed: true });
      expect(await throttle.recordFailure(key, POLICY)).toBe(false);
    }
    expect(await throttle.admit(key, POLICY)).toEqual({ allowed: true });
    expect(await throttle.recordFailure(key, POLICY)).toBe(true);
    const refused = await throttle.admit(key, POLICY);
    expect(refused).toMatchObject({ allowed: false, reason: 'locked' });
    if (refused.allowed) throw new Error('unreachable');
    expect(refused.retryAfterSeconds).toBeGreaterThan(890);
    expect(refused.retryAfterSeconds).toBeLessThanOrEqual(900);
    expect(await row(key)).toMatchObject({ failures: 0, locked: true });
  });

  it('REQ-216: a lock ends on time, by the database clock', async () => {
    const key = account();
    for (let i = 0; i < 5; i += 1) {
      await throttle.admit(key, POLICY);
      await throttle.recordFailure(key, POLICY);
    }
    expect((await throttle.admit(key, POLICY)).allowed).toBe(false);
    await db.pool.query(
      `UPDATE login_throttle SET locked_until = now() - interval '1 second',
         window_started_at = now() - interval '16 minutes' WHERE account_sha256 = $1`,
      [key],
    );
    expect(await throttle.admit(key, POLICY)).toEqual({ allowed: true });
    expect(await row(key)).toMatchObject({ attempts: 1, failures: 0, locked: false });
  });

  it('REQ-216: a success clears the failures, so failures must be consecutive to lock', async () => {
    const key = account();
    for (let i = 0; i < 4; i += 1) {
      await throttle.admit(key, POLICY);
      await throttle.recordFailure(key, POLICY);
    }
    await throttle.recordSuccess(key);
    await throttle.admit(key, POLICY);
    expect(await throttle.recordFailure(key, POLICY)).toBe(false);
    expect(await row(key)).toMatchObject({ failures: 1, locked: false });
  });

  it('REQ-216: attempts past the limit are refused whatever their outcome, until the window ends', async () => {
    const key = account();
    for (let i = 0; i < 10; i += 1) {
      expect((await throttle.admit(key, POLICY)).allowed).toBe(true);
      await throttle.recordSuccess(key);
    }
    const refused = await throttle.admit(key, POLICY);
    expect(refused).toMatchObject({ allowed: false, reason: 'too_many_attempts' });
    await db.pool.query(
      `UPDATE login_throttle SET window_started_at = now() - interval '15 minutes'
       WHERE account_sha256 = $1`,
      [key],
    );
    expect(await throttle.admit(key, POLICY)).toEqual({ allowed: true });
  });

  it('REQ-216: racing attempts are counted exactly, so no more than the limit get through', async () => {
    const key = account();
    const results = await Promise.all(
      Array.from({ length: 20 }, () => throttle.admit(key, POLICY)),
    );
    expect(results.filter((r) => r.allowed)).toHaveLength(10);
    expect(await row(key)).toMatchObject({ attempts: 20 });
  });

  it('REQ-216: racing failures lock the account exactly once', async () => {
    const key = account();
    await throttle.admit(key, POLICY);
    const locked = await Promise.all(
      Array.from({ length: 5 }, () => throttle.recordFailure(key, POLICY)),
    );
    expect(locked.filter(Boolean)).toHaveLength(1);
  });

  it('REQ-216: the sweep deletes only rows whose window and lock are both long over', async () => {
    const stale = account();
    const lockedStale = account();
    const fresh = account();
    for (const k of [stale, lockedStale, fresh]) await throttle.admit(k, POLICY);
    await db.pool.query(
      `UPDATE login_throttle SET updated_at = now() - interval '1 hour'
       WHERE account_sha256 = ANY($1)`,
      [[stale, lockedStale]],
    );
    await db.pool.query(
      `UPDATE login_throttle SET locked_until = now() + interval '5 minutes'
       WHERE account_sha256 = $1`,
      [lockedStale],
    );
    expect(await throttle.sweep(900, 100)).toBe(1);
    expect(await row(stale)).toBeUndefined();
    expect(await row(lockedStale)).toBeDefined();
    expect(await row(fresh)).toBeDefined();
  });
});
