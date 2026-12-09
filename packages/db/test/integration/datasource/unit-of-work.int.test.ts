import { sql, type Kysely } from 'kysely';
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DatabaseFailureError, LeaseLostError } from '@relay/engine';
import {
  createDb,
  createPool,
  createUnitOfWork,
  type Database,
  type DatabasePoolConfig,
  type Outcome,
} from '@relay/db';
import { insertQueuedRun, insertWorkflow, readJob } from '../../../../../test/harness/builders.js';
import { createTestDatabase, type TestDatabase } from '../../../../../test/harness/test-db.js';

let db: TestDatabase;
const pools: pg.Pool[] = [];
const idleErrors: Error[] = [];

function config(overrides: Partial<DatabasePoolConfig> = {}): DatabasePoolConfig {
  return {
    connectionString: db.url,
    max: 4,
    applicationName: 'relay-worker:test',
    statementTimeoutMs: 5_000,
    idleInTransactionTimeoutMs: 15_000,
    ...overrides,
  };
}

function open(overrides: Partial<DatabasePoolConfig> = {}): {
  pool: pg.Pool;
  kdb: Kysely<Database>;
} {
  const pool = createPool(config(overrides), { onIdleClientError: (e) => idleErrors.push(e) });
  pools.push(pool);
  return { pool, kdb: createDb(pool) };
}

// The tests use the transaction itself as their "repositories".
const asExecutor = (trx: Kysely<Database>): Kysely<Database> => trx;

function rejectAfter(ms: number, message: string): Promise<never> {
  return new Promise((_, reject) => {
    setTimeout(() => {
      reject(new Error(message));
    }, ms).unref();
  });
}

async function show(trx: Kysely<Database>, setting: string): Promise<string> {
  const res = await sql<{ value: string }>`SELECT current_setting(${setting}) AS value`.execute(
    trx,
  );
  return res.rows[0]?.value ?? '';
}

beforeAll(async () => {
  db = await createTestDatabase();
  // A database default the unit of work must override (D-037).
  await db.pool.query(
    `ALTER DATABASE ${db.name} SET default_transaction_isolation = 'serializable'`,
  );
});
afterAll(async () => {
  await Promise.all(pools.map((p) => p.end()));
  await db.drop();
});

describe('unit of work', () => {
  it('REQ-712: a workspace given as a function is read at the start of each transaction', async () => {
    const { kdb } = open();
    let next = 'ws_a';
    const uow = createUnitOfWork(kdb, asExecutor, { workspaceId: () => next });
    const read = () =>
      uow.transaction(async (trx) => ({
        ok: true,
        ws: (
          await sql<{ ws: string }>`SELECT current_setting('relay.workspace_id') AS ws`.execute(trx)
        ).rows[0]?.ws,
      }));
    expect((await read()).ws).toBe('ws_a');
    next = 'ws_b';
    expect((await read()).ws).toBe('ws_b');
    const refusing = createUnitOfWork(kdb, asExecutor, {
      workspaceId: () => {
        throw new Error('no tenant');
      },
    });
    await expect(refusing.transaction(() => Promise.resolve({ ok: true }))).rejects.toThrow(
      'no tenant',
    );
  });

  it('REQ-065: every transaction runs at READ COMMITTED even when the database default is stricter', async () => {
    const { kdb } = open();
    const uow = createUnitOfWork(kdb, asExecutor);
    const level = await uow.transaction(async (trx) => ({
      ok: true,
      level: await show(trx, 'transaction_isolation'),
    }));
    expect(level.level).toBe('read committed');
    // Outside the unit of work the database default still applies.
    expect(await show(kdb, 'transaction_isolation')).toBe('serializable');
  });

  it('REQ-065: commits on ok, rolls back on a failed outcome and on a throw', async () => {
    const { kdb } = open();
    const uow = createUnitOfWork(kdb, asExecutor);
    const wf = await insertWorkflow(db.pool);
    const rename = (name: string) => (trx: Kysely<Database>) =>
      trx.updateTable('workflows').set({ name }).where('id', '=', wf).execute();
    const nameNow = async (): Promise<string | undefined> =>
      (await kdb.selectFrom('workflows').select('name').where('id', '=', wf).executeTakeFirst())
        ?.name;

    await uow.transaction(async (trx) => {
      await rename('committed')(trx);
      return { ok: true };
    });
    expect(await nameNow()).toBe('committed');

    const failed = await uow.transaction(async (trx) => {
      await rename('rolled back')(trx);
      return { ok: false, error: 'not_pending' };
    });
    expect(failed).toEqual({ ok: false, error: 'not_pending' });
    expect(await nameNow()).toBe('committed');

    await expect(
      uow.transaction(async (trx) => {
        await rename('thrown')(trx);
        throw new Error('boom');
      }),
    ).rejects.toThrow('boom');
    expect(await nameNow()).toBe('committed');
  });

  it('REQ-065: a real deadlock (40P01) is retried once and then succeeds', async () => {
    const { kdb } = open();
    const retried: unknown[] = [];
    const uow = createUnitOfWork(kdb, asExecutor, { onDeadlockRetry: (e) => retried.push(e) });
    const wf = await insertWorkflow(db.pool);
    const a = await insertQueuedRun(db.pool, { workflowId: wf });
    const b = await insertQueuedRun(db.pool, { workflowId: wf });

    let bothLocked = 0;
    let release = (): void => undefined;
    const gate = new Promise<void>((r) => (release = r));
    const runs = new Map<string, number>();
    // Each callback locks its first job, waits until the other has too, then wants the other's.
    // The victim's retry waits for the survivor to commit first. Postgres doesn't hand a freed row
    // lock to the session already queued for it, so once the victim's transaction aborts, a retry
    // that runs at once can retake its first row before the survivor wakes and deadlock again.
    const lockBoth =
      (first: string, second: string, survivor: () => Promise<unknown>) =>
      async (trx: Kysely<Database>) => {
        const run = (runs.get(first) ?? 0) + 1;
        runs.set(first, run);
        // Bounded, so a regression that retries both sides fails here instead of hanging.
        if (run > 1)
          await Promise.race([survivor(), rejectAfter(3_000, 'survivor never committed')]);
        await trx
          .selectFrom('jobs')
          .select('run_id')
          .where('run_id', '=', first)
          .forUpdate()
          .execute();
        bothLocked += 1;
        if (bothLocked === 2) release();
        await gate;
        await trx
          .selectFrom('jobs')
          .select('run_id')
          .where('run_id', '=', second)
          .forUpdate()
          .execute();
        return { ok: true };
      };
    const ab: Promise<Outcome> = uow.transaction(lockBoth(a, b, () => ba));
    const ba: Promise<Outcome> = uow.transaction(lockBoth(b, a, () => ab));
    const results = await Promise.all([ab, ba]);
    expect(results).toEqual([{ ok: true }, { ok: true }]);
    // One callback ran once, the deadlock victim's ran twice.
    expect([...runs.values()].sort()).toEqual([1, 2]);
    expect(retried).toHaveLength(1);
    expect(retried[0]).toMatchObject({ code: '40P01' });
  });

  it('REQ-065: the deadlock retry waits its pause with no transaction or connection held', async () => {
    const { pool, kdb } = open({ max: 1 });
    // Pool counters read halfway through the pause: the first attempt's only connection must be
    // back in the pool, idle, with nobody waiting for it.
    let midPause: { total: number; idle: number; waiting: number } | undefined;
    const starts: number[] = [];
    const uow = createUnitOfWork(kdb, asExecutor, {
      deadlockRetryDelayMs: () => {
        setTimeout(() => {
          midPause = { total: pool.totalCount, idle: pool.idleCount, waiting: pool.waitingCount };
        }, 100);
        return 200;
      },
    });
    const outcome = await uow.transaction(async (trx) => {
      starts.push(Date.now());
      await sql`SELECT 1`.execute(trx);
      if (starts.length === 1)
        throw Object.assign(new Error('deadlock detected'), { code: '40P01' });
      return { ok: true };
    });
    expect(outcome).toEqual({ ok: true });
    expect(midPause).toEqual({ total: 1, idle: 1, waiting: 0 });
    expect(starts).toHaveLength(2);
    expect((starts[1] ?? 0) - (starts[0] ?? 0)).toBeGreaterThanOrEqual(190);
  });

  it('REQ-065: with no delay given, the deadlock retry still pauses at least 10 ms', async () => {
    const { kdb } = open();
    const uow = createUnitOfWork(kdb, asExecutor);
    const starts: number[] = [];
    await uow.transaction(async (trx) => {
      starts.push(performance.now());
      await sql`SELECT 1`.execute(trx);
      if (starts.length === 1)
        throw Object.assign(new Error('deadlock detected'), { code: '40P01' });
      return { ok: true };
    });
    expect(starts).toHaveLength(2);
    // setTimeout can fire up to about 1 ms early on a coarse clock.
    expect((starts[1] ?? 0) - (starts[0] ?? 0)).toBeGreaterThanOrEqual(9);
  });

  it('REQ-052: a deadlock (40P01) on the retry surfaces after that one retry', async () => {
    const { kdb } = open();
    const retried: unknown[] = [];
    const uow = createUnitOfWork(kdb, asExecutor, { onDeadlockRetry: (e) => retried.push(e) });
    let calls = 0;
    const err: unknown = await uow
      .transaction(async (trx) => {
        calls += 1;
        await sql`SELECT 1`.execute(trx);
        throw Object.assign(new Error('deadlock detected'), { code: '40P01' });
      })
      .then(
        () => undefined,
        (e: unknown) => e,
      );
    expect(err).toBeInstanceOf(DatabaseFailureError);
    expect(err).toMatchObject({ cause: { code: '40P01' } });
    expect(calls).toBe(2);
    expect(retried).toHaveLength(1);
    expect(retried[0]).toMatchObject({ code: '40P01' });
  });

  it('REQ-065: a serialization failure (40001) surfaces with no retry', async () => {
    const { kdb } = open();
    const uow = createUnitOfWork(kdb, asExecutor);
    let calls = 0;
    await expect(
      uow.transaction(async (trx) => {
        calls += 1;
        await sql`SELECT 1`.execute(trx);
        throw Object.assign(new Error('could not serialize access'), { code: '40001' });
      }),
    ).rejects.toMatchObject({ code: '40001' });
    expect(calls).toBe(1);
  });

  it('REQ-065: a failed COMMIT surfaces once, is not retried, and gives its connection back', async () => {
    const { kdb } = open({ max: 1, connectionTimeoutMs: 500 });
    await sql`CREATE TABLE commit_probe (k int UNIQUE DEFERRABLE INITIALLY DEFERRED)`.execute(kdb);
    const uow = createUnitOfWork(kdb, asExecutor);
    let calls = 0;
    // The deferred unique check runs at COMMIT, so the callback itself succeeds.
    await expect(
      uow.transaction(async (trx) => {
        calls += 1;
        await sql`INSERT INTO commit_probe VALUES (1), (1)`.execute(trx);
        return { ok: true };
      }),
    ).rejects.toMatchObject({ name: 'CommitFailedError', cause: { code: '23505' } });
    expect(calls).toBe(1);
    // The pool's only connection is free again.
    const after = await uow.transaction(async (trx) => ({
      ok: true,
      rows: (await sql<{ n: string }>`SELECT count(*) AS n FROM commit_probe`.execute(trx)).rows,
    }));
    expect(after.rows).toEqual([{ n: '0' }]);
  });

  it('REQ-074: an idle pool client killed by the server is reported, not thrown', async () => {
    const { kdb } = open();
    const before = idleErrors.length;
    const pid = (await sql<{ pid: number }>`SELECT pg_backend_pid() AS pid`.execute(kdb)).rows[0]
      ?.pid;
    await db.pool.query('SELECT pg_terminate_backend($1)', [pid]);
    await expect.poll(() => idleErrors.length, { timeout: 2_000 }).toBe(before + 1);
    // The pool replaces the dropped client.
    expect(await show(kdb, 'application_name')).toBe('relay-worker:test');
  });

  it('REQ-074: every pool connection carries the session guards from config', async () => {
    const { kdb } = open({ applicationName: 'relay-api', lockTimeoutMs: 2_000 });
    const uow = createUnitOfWork(kdb, asExecutor);
    const settings = await uow.transaction(async (trx) => ({
      ok: true,
      statement: await show(trx, 'statement_timeout'),
      idle: await show(trx, 'idle_in_transaction_session_timeout'),
      lock: await show(trx, 'lock_timeout'),
      app: await show(trx, 'application_name'),
    }));
    expect(settings).toMatchObject({ statement: '5s', idle: '15s', lock: '2s', app: 'relay-api' });

    const worker = open().kdb;
    const workerLock = await createUnitOfWork(worker, asExecutor).transaction(async (trx) => ({
      ok: true,
      lock: await show(trx, 'lock_timeout'),
    }));
    expect(workerLock.lock).toBe('0');
  });

  it('REQ-074: a transaction left idle past the timeout is ended and its job row lock freed', async () => {
    const { pool } = open({ idleInTransactionTimeoutMs: 300 });
    const wf = await insertWorkflow(db.pool);
    const runId = await insertQueuedRun(db.pool, { workflowId: wf });
    const hung = await pool.connect();
    hung.on('error', () => undefined);
    await hung.query('BEGIN');
    await hung.query('SELECT 1 FROM jobs WHERE run_id = $1 FOR UPDATE', [runId]);
    await new Promise((r) => setTimeout(r, 800));
    await expect(hung.query('SELECT 1')).rejects.toThrow();
    hung.release(true);

    // Another session can lock and write the row right away.
    const other = open({ lockTimeoutMs: 500 }).kdb;
    await createUnitOfWork(other, asExecutor).transaction(async (trx) => {
      await trx.updateTable('jobs').set({ claims: 7 }).where('run_id', '=', runId).execute();
      return { ok: true };
    });
    expect((await readJob(db.pool, runId)).claims).toBe(7);
  });

  it('REQ-074: the client-side query timeout ends a wait the server does not', async () => {
    const { kdb } = open({ statementTimeoutMs: 10_000, queryTimeoutMs: 300 });
    await expect(sql`SELECT pg_sleep(2)`.execute(kdb)).rejects.toThrow(/timeout/i);
  });

  it('REQ-074: a caller that gets no pool connection in time fails instead of hanging', async () => {
    const { pool } = open({ max: 1, connectionTimeoutMs: 200 });
    const held = await pool.connect();
    try {
      await expect(pool.connect()).rejects.toThrow(/timeout/i);
    } finally {
      held.release();
    }
  });

  it('D-071: a database failure is tagged at the boundary; a bug and a lost lease pass through as is', async () => {
    const { kdb } = open();
    const uow = createUnitOfWork(kdb, asExecutor);
    await expect(
      uow.transaction(async (trx) => {
        await sql`SET LOCAL statement_timeout = 10`.execute(trx);
        await sql`SELECT pg_sleep(1)`.execute(trx);
        return { ok: true };
      }),
    ).rejects.toMatchObject({ name: 'DatabaseFailureError', cause: { code: '57014' } });
    const bug = new TypeError('x is undefined');
    await expect(uow.transaction(() => Promise.reject(bug))).rejects.toBe(bug);
    const lost = new LeaseLostError('run_1', 1);
    await expect(uow.transaction(() => Promise.reject(lost))).rejects.toBe(lost);
  });
});
