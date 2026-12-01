import { sql } from 'kysely';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  createDb,
  createPool,
  createRepositories,
  createUnitOfWork,
  type QueryDescription,
  type QueryObserver,
} from '@relay/db';
import { createTestDatabase, type TestDatabase } from '../../../../../test/harness/test-db.js';

let tdb: TestDatabase;
beforeAll(async () => {
  tdb = await createTestDatabase();
});
afterAll(async () => {
  await tdb.drop();
});

/** Records every query the observer sees, with whether it threw and the error's SQLSTATE. */
function recorder() {
  const seen: (QueryDescription & { failed: string | null })[] = [];
  const observe: QueryObserver = async (query, run) => {
    try {
      const out = await run();
      seen.push({ ...query, failed: null });
      return out;
    } catch (err) {
      const code = typeof err === 'object' && err !== null && 'code' in err ? err.code : undefined;
      seen.push({ ...query, failed: typeof code === 'string' ? code : 'unknown' });
      throw err;
    }
  };
  return { seen, observe };
}

const pool = (url: string) =>
  createPool(
    {
      connectionString: url,
      max: 2,
      applicationName: 'relay-api',
      statementTimeoutMs: 5_000,
      idleInTransactionTimeoutMs: 15_000,
    },
    { onIdleClientError: () => undefined },
  );

describe('query observer (REQ-274)', () => {
  it('REQ-274: sees every statement of a transaction, named by operation and table, never by value', async () => {
    const { seen, observe } = recorder();
    const db = createDb(pool(tdb.url), { observe });
    try {
      const uow = createUnitOfWork(db, createRepositories);
      await uow.transaction(async ({ workflows }) => {
        await workflows.get('wf_customer@example.com');
        return { ok: true };
      });
      expect(seen[0]).toEqual({ operation: 'BEGIN', table: null, failed: null });
      expect(seen.at(-1)).toEqual({ operation: 'COMMIT', table: null, failed: null });
      expect(seen).toContainEqual({ operation: 'SELECT', table: 'workflows', failed: null });
      expect(JSON.stringify(seen)).not.toContain('example.com');
    } finally {
      await db.destroy();
    }
  });

  it('REQ-274: a failed statement reaches the observer with its SQLSTATE, and the caller still gets the error', async () => {
    const { seen, observe } = recorder();
    const db = createDb(pool(tdb.url), { observe });
    try {
      await expect(sql`select * from no_such_table`.execute(db)).rejects.toMatchObject({
        code: '42P01',
      });
      expect(seen).toEqual([{ operation: 'SELECT', table: 'no_such_table', failed: '42P01' }]);
    } finally {
      await db.destroy();
    }
  });

  it('REQ-274: rollback and release still reach the driver through the observed connection', async () => {
    const { seen, observe } = recorder();
    const db = createDb(pool(tdb.url), { observe });
    try {
      await expect(
        db.transaction().execute(async (tx) => {
          await sql`select 1`.execute(tx);
          throw new Error('roll back');
        }),
      ).rejects.toThrow('roll back');
      expect(seen.map((q) => q.operation)).toEqual(['BEGIN', 'SELECT', 'ROLLBACK']);
      // The connection went back to the pool: a second query on a 2-connection pool still runs.
      await sql`select 1`.execute(db);
      await sql`select 1`.execute(db);
    } finally {
      await db.destroy();
    }
  });

  it('REQ-274: inserts, updates and deletes name their target table, schema-qualified or not', async () => {
    const { seen, observe } = recorder();
    const db = createDb(pool(tdb.url), { observe });
    try {
      await db.transaction().execute(async (tx) => {
        await sql`create temporary table obs_t (id int) on commit drop`.execute(tx);
        await sql`insert into obs_t (id) values (${1})`.execute(tx);
        await sql`update "obs_t" set id = ${2}`.execute(tx);
        await sql`delete from pg_temp.obs_t where id = ${2}`.execute(tx);
      });
      expect(seen.filter((q) => q.table === 'obs_t').map((q) => [q.operation, q.table])).toEqual([
        ['INSERT', 'obs_t'],
        ['UPDATE', 'obs_t'],
        ['DELETE', 'obs_t'],
      ]);
    } finally {
      await db.destroy();
    }
  });

  it('REQ-274: the observer and the Kysely query log work together, each statement seen once by both', async () => {
    const { seen, observe } = recorder();
    const logged: string[] = [];
    const db = createDb(pool(tdb.url), {
      observe,
      log: (event) => {
        logged.push(event.level);
      },
    });
    try {
      await sql`select 1`.execute(db);
      await db.transaction().execute(async (tx) => {
        await sql`select 2`.execute(tx);
      });
      expect(seen.map((q) => q.operation)).toEqual(['SELECT', 'BEGIN', 'SELECT', 'COMMIT']);
      expect(logged).toEqual(['query', 'query', 'query', 'query']);
    } finally {
      await db.destroy();
    }
  });

  it('REQ-274: without an observer the database behaves exactly as before', async () => {
    const db = createDb(pool(tdb.url));
    try {
      const { rows } = await sql<{ one: number }>`select 1 as one`.execute(db);
      expect(rows).toEqual([{ one: 1 }]);
    } finally {
      await db.destroy();
    }
  });
});
