import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, pingDatabase } from '@relay/db';
import { createTestDatabase, type TestDatabase } from '../../../../../test/harness/test-db.js';

let tdb: TestDatabase;
beforeAll(async () => {
  tdb = await createTestDatabase();
});
afterAll(async () => {
  await tdb.drop();
});

const poolConfig = (connectionString: string) => ({
  connectionString,
  max: 2,
  applicationName: 'relay-api',
  statementTimeoutMs: 5_000,
  idleInTransactionTimeoutMs: 15_000,
  lockTimeoutMs: 2_000,
  connectionTimeoutMs: 500,
});

describe('database ping', () => {
  it('REQ-069: answers ok against a live database', async () => {
    const db = createDb(createPool(poolConfig(tdb.url), { onIdleClientError: () => undefined }));
    try {
      expect(await pingDatabase(db, 1_000)).toEqual({ ok: true });
    } finally {
      await db.destroy();
    }
  });

  it('REQ-069: reports not ready, without throwing, when nothing listens', async () => {
    const dead = new URL(tdb.url);
    dead.port = '1';
    const db = createDb(
      createPool(poolConfig(dead.toString()), { onIdleClientError: () => undefined }),
    );
    try {
      const res = await pingDatabase(db, 1_000);
      expect(res.ok).toBe(false);
    } finally {
      await db.destroy();
    }
  });

  it('REQ-069: an answer slower than the timeout is not ready', async () => {
    const pool = createPool(
      { ...poolConfig(tdb.url), max: 1, connectionTimeoutMs: 5_000 },
      {
        onIdleClientError: () => undefined,
      },
    );
    const db = createDb(pool);
    try {
      // The only connection is busy, so the ping waits past its timeout for one.
      const busy = pool.query('select pg_sleep(1)');
      expect(await pingDatabase(db, 200)).toEqual({ ok: false, reason: 'timeout' });
      await busy;
    } finally {
      await db.destroy();
    }
  });
});
