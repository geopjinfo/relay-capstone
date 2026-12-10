import { sql, type Kysely, type LogEvent } from 'kysely';
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  cancelHeldBackend,
  createDb,
  createPool,
  createUnitOfWork,
  HoldCapExceededError,
  type Database,
} from '@relay/db';
import { createTestDatabase, type TestDatabase } from '../../../../../test/harness/test-db.js';

let db: TestDatabase;
const pools: pg.Pool[] = [];

function open(
  max: number,
  log?: (event: LogEvent) => void,
): { pool: pg.Pool; kdb: Kysely<Database> } {
  const pool = createPool(
    {
      connectionString: db.url,
      max,
      applicationName: 'relay-api:hold-cap-test',
      statementTimeoutMs: 10_000,
      idleInTransactionTimeoutMs: 15_000,
      queryTimeoutMs: 12_000,
    },
    { onIdleClientError: () => undefined },
  );
  pools.push(pool);
  return { pool, kdb: createDb(pool, log === undefined ? {} : { log }) };
}

const asExecutor = (trx: Kysely<Database>): Kysely<Database> => trx;

async function insertProbe(trx: Kysely<Database>, id: string): Promise<void> {
  await sql`INSERT INTO hold_cap_probe (id) VALUES (${id})`.execute(trx);
}

async function probeExists(id: string): Promise<boolean> {
  const res = await db.pool.query('SELECT 1 FROM hold_cap_probe WHERE id = $1', [id]);
  return res.rowCount === 1;
}

beforeAll(async () => {
  db = await createTestDatabase();
  await db.pool.query('CREATE TABLE hold_cap_probe (id text PRIMARY KEY)');
});
afterAll(async () => {
  await Promise.all(pools.map((p) => p.end()));
  await db.drop();
});

describe('unit of work hold cap', () => {
  it('REQ-746: a transaction past the cap is cancelled, rolled back and fails with HoldCapExceededError; the pool stays usable', async () => {
    const { pool, kdb } = open(2);
    const uow = createUnitOfWork(kdb, asExecutor, { holdCapMs: 200 });
    const started = Date.now();
    await expect(
      uow.transaction(async (trx) => {
        await insertProbe(trx, 'slow');
        await sql`SELECT pg_sleep(3)`.execute(trx);
        return { ok: true };
      }),
    ).rejects.toBeInstanceOf(HoldCapExceededError);
    // Cancelled near the cap, not after the 3 s sleep.
    expect(Date.now() - started).toBeLessThan(1_500);
    expect(await probeExists('slow')).toBe(false);
    const next = await uow.transaction(async (trx) => {
      await insertProbe(trx, 'after');
      return { ok: true };
    });
    expect(next.ok).toBe(true);
    expect(await probeExists('after')).toBe(true);
    expect(pool.totalCount).toBeLessThanOrEqual(2);
  });

  it('REQ-746: a callback that swallows the cancel and returns ok still rolls back', async () => {
    const { kdb } = open(2);
    const uow = createUnitOfWork(kdb, asExecutor, { holdCapMs: 150 });
    await expect(
      uow.transaction(async (trx) => {
        await insertProbe(trx, 'swallowed');
        await sql`SELECT pg_sleep(2)`.execute(trx).catch(() => undefined);
        return { ok: true };
      }),
    ).rejects.toMatchObject({ code: 'hold_cap_exceeded' });
    expect(await probeExists('swallowed')).toBe(false);
  });

  it('REQ-746: a deadlock that surfaces after the cap fired is not retried as a deadlock', async () => {
    const { kdb } = open(2);
    let calls = 0;
    const retried: unknown[] = [];
    const uow = createUnitOfWork(kdb, asExecutor, {
      holdCapMs: 100,
      deadlockRetryDelayMs: () => 0,
      onDeadlockRetry: (err) => retried.push(err),
    });
    // Idle past the cap between statements, then fail the way a deadlock victim does: the
    // 40P01 must stay inside HoldCapExceededError, or the retry would run the work again.
    const deadlock = Object.assign(new Error('deadlock detected'), { code: '40P01' });
    const failure = await uow
      .transaction(async (trx) => {
        calls += 1;
        await insertProbe(trx, 'deadlocked');
        await new Promise((r) => setTimeout(r, 300));
        throw deadlock;
      })
      .catch((err: unknown) => err);
    expect(failure).toBeInstanceOf(HoldCapExceededError);
    expect(failure instanceof HoldCapExceededError ? failure.cause : null).toBe(deadlock);
    expect(calls).toBe(1);
    expect(retried).toEqual([]);
    expect(await probeExists('deadlocked')).toBe(false);
  });

  it('REQ-746: a transaction under the cap commits as before, with its workspace set', async () => {
    const { kdb } = open(2);
    const uow = createUnitOfWork(kdb, asExecutor, { holdCapMs: 2_000, workspaceId: 'ws_cap' });
    const res = await uow.transaction(async (trx) => {
      await insertProbe(trx, 'fast');
      const ws = await sql<{
        v: string;
      }>`SELECT current_setting('relay.workspace_id') AS v`.execute(trx);
      return { ok: true, ws: ws.rows[0]?.v };
    });
    expect(res.ws).toBe('ws_cap');
    expect(await probeExists('fast')).toBe(true);
  });

  it('REQ-746: with no cap the unit of work issues no extra query', async () => {
    const queries: string[] = [];
    const { kdb } = open(1, (e) => queries.push(e.query.sql));
    const plain = createUnitOfWork(kdb, asExecutor);
    await plain.transaction(async (trx) => {
      await sql`SELECT 1`.execute(trx);
      return { ok: true };
    });
    expect(
      queries.filter((q) => !/^(begin|commit|rollback|start transaction)/i.test(q.trim())),
    ).toEqual(['SELECT 1']);
    queries.length = 0;
    const capped = createUnitOfWork(kdb, asExecutor, { holdCapMs: 1_000 });
    await capped.transaction(async (trx) => {
      await sql`SELECT 1`.execute(trx);
      return { ok: true };
    });
    expect(queries.some((q) => q.includes('pg_backend_pid'))).toBe(true);
  });

  it("REQ-746: a late cancel can't reach the next transaction on the same connection", async () => {
    const { kdb } = open(1);
    const { kdb: other } = open(1);
    const backend = (trx: Kysely<Database>) =>
      sql<{ pid: number; xs: string }>`
        SELECT pg_backend_pid() AS pid, extract(epoch FROM now())::text AS xs`.execute(trx);
    const first = await kdb.transaction().execute(async (trx) => (await backend(trx)).rows[0]);
    if (first === undefined) throw new Error('no backend row');
    // The same single connection serves the next transaction; the stale cancel must miss it.
    const second = kdb.transaction().execute(async (trx) => {
      const own = (await backend(trx)).rows[0];
      await sql`SELECT pg_sleep(0.6)`.execute(trx);
      return own;
    });
    await new Promise((r) => setTimeout(r, 150));
    await cancelHeldBackend(other, first.pid, first.xs);
    const own = await second;
    expect(own?.pid).toBe(first.pid);
    // Control: the same call with the live transaction's start does cancel it.
    const third = kdb.transaction().execute(async (trx) => {
      const mine = (await backend(trx)).rows[0];
      if (mine === undefined) throw new Error('no backend row');
      setTimeout(() => void cancelHeldBackend(other, mine.pid, mine.xs), 150);
      await sql`SELECT pg_sleep(2)`.execute(trx);
    });
    await expect(third).rejects.toMatchObject({ code: '57014' });
  });
});
