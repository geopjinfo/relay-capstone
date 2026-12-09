import { randomBytes } from 'node:crypto';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { WORKSPACE_SETTING } from '@relay/db';
import { createTestDatabase, type TestDatabase } from '../../../../../test/harness/test-db.js';
import { seedTwoTenants, type TwoTenants } from '../../../../../test/harness/two-tenant.js';

// The database leak suite, api half (REQ-761): as a real LOGIN member of relay_api with tenant
// A's workspace set, every tenant table hides tenant B and refuses B's workspace on write. The
// tables come from the catalog, so a new one is covered the day its migration lands. The worker
// half waits on the worker running under RLS (REQ-714).

const suffix = randomBytes(4).toString('hex');
const API_LOGIN = `relay_api_leak_${suffix}`;
const PASSWORD = randomBytes(12).toString('hex');

let db: TestDatabase;
let apiPool: pg.Pool;
let t: TwoTenants;
let tables: TableInfo[];

interface TableInfo {
  readonly name: string;
  readonly select: boolean;
  readonly insertWs: boolean;
  readonly updateWs: boolean;
  readonly del: boolean;
  /** B's rows as the owner sees them, below RLS. */
  readonly bRows: number;
  readonly aRows: number;
}

const q = (name: string): string => pg.escapeIdentifier(name);

/** Runs `fn` as the api login with A's workspace set, always rolled back. */
async function asA<T>(fn: (c: pg.PoolClient) => Promise<T>): Promise<T> {
  const c = await apiPool.connect();
  try {
    await c.query('BEGIN');
    await c.query('SELECT set_config($1, $2, true)', [WORKSPACE_SETTING, t.a.workspaceId]);
    return await fn(c);
  } finally {
    await c.query('ROLLBACK');
    c.release();
  }
}

/** Runs one statement under a savepoint: the error it raised, or the rows it touched. */
async function attempt(
  c: pg.PoolClient,
  sql: string,
  params: unknown[],
): Promise<{ err: unknown; rows: number }> {
  await c.query('SAVEPOINT probe');
  try {
    const res = await c.query(sql, params);
    await c.query('RELEASE SAVEPOINT probe');
    return { err: null, rows: res.rowCount ?? 0 };
  } catch (err) {
    await c.query('ROLLBACK TO SAVEPOINT probe');
    return { err, rows: 0 };
  }
}

const messageOf = (err: unknown): string => (err instanceof Error ? err.message : String(err));
const codeOf = (err: unknown): unknown =>
  typeof err === 'object' && err !== null && 'code' in err ? err.code : undefined;

beforeAll(async () => {
  db = await createTestDatabase();
  await db.pool.query(`CREATE ROLE ${API_LOGIN} LOGIN PASSWORD '${PASSWORD}' IN ROLE relay_api`);
  const u = new URL(db.url);
  u.username = API_LOGIN;
  u.password = PASSWORD;
  apiPool = new pg.Pool({ connectionString: u.toString(), max: 2 });
  apiPool.on('error', () => undefined);
  t = await seedTwoTenants(db.pool, { a: 'fresh' });
  const res = await db.pool.query<{
    name: string;
    sel: boolean;
    ins: boolean;
    upd: boolean;
    del: boolean;
  }>(
    `SELECT c.relname AS name,
            has_table_privilege('relay_api', c.oid, 'SELECT') AS sel,
            has_column_privilege('relay_api', c.oid, 'workspace_id', 'INSERT') AS ins,
            has_column_privilege('relay_api', c.oid, 'workspace_id', 'UPDATE') AS upd,
            has_table_privilege('relay_api', c.oid, 'DELETE') AS del
     FROM pg_class c
     JOIN pg_attribute a ON a.attrelid = c.oid AND a.attname = 'workspace_id' AND NOT a.attisdropped
     WHERE c.relnamespace = current_schema()::regnamespace
       AND c.relkind IN ('r', 'p') AND NOT c.relispartition
     ORDER BY 1`,
  );
  tables = [];
  for (const r of res.rows) {
    const counts = await db.pool.query<{ a: number; b: number }>(
      `SELECT count(*) FILTER (WHERE workspace_id = $1)::int AS a,
              count(*) FILTER (WHERE workspace_id = $2)::int AS b
       FROM ${q(r.name)}`,
      [t.a.workspaceId, t.b.workspaceId],
    );
    tables.push({
      name: r.name,
      select: r.sel,
      insertWs: r.ins,
      updateWs: r.upd,
      del: r.del,
      aRows: counts.rows[0]?.a ?? 0,
      bRows: counts.rows[0]?.b ?? 0,
    });
  }
});

afterAll(async () => {
  await apiPool.end();
  await db.pool.query(`DROP ROLE IF EXISTS ${API_LOGIN}`);
  await db.drop();
});

describe('database leak suite, api role', () => {
  it('REQ-761: the catalog lists the tenant tables and the fixture gave B rows to probe', () => {
    expect(tables.length).toBeGreaterThan(80);
    const withB = tables.filter((x) => x.bRows > 0).map((x) => x.name);
    // The fixture's kinds (REQ-704); the rest are checked on write and as empty reads.
    for (const name of ['workflows', 'runs', 'steps', 'approvals', 'secrets', 'connections']) {
      expect(withB, name).toContain(name);
    }
  });

  it("REQ-761: with A's workspace set, every readable tenant table returns none of B's rows", async () => {
    await asA(async (c) => {
      for (const x of tables.filter((y) => y.select)) {
        const n = await c.query<{ n: number }>(
          `SELECT count(*)::int AS n FROM ${q(x.name)} WHERE workspace_id <> $1`,
          [t.a.workspaceId],
        );
        expect(n.rows[0]?.n, x.name).toBe(0);
        // A's own rows stay visible, so the zero above isn't an empty table read.
        const own = await c.query<{ n: number }>(`SELECT count(*)::int AS n FROM ${q(x.name)}`);
        expect(own.rows[0]?.n, x.name).toBe(x.aRows);
      }
    });
  });

  it("REQ-761: an insert carrying B's workspace is refused by the RLS policy in every table", async () => {
    // Taken below RLS, before the api session opens: one of B's rows per table, to copy from.
    const sample = new Map<string, Record<string, unknown>>();
    for (const x of tables.filter((y) => y.bRows > 0)) {
      const r = await db.pool.query<{ row: Record<string, unknown> }>(
        `SELECT to_jsonb(x) AS row FROM ${q(x.name)} x WHERE workspace_id = $1 LIMIT 1`,
        [t.b.workspaceId],
      );
      const row = r.rows[0]?.row;
      if (row !== undefined) sample.set(x.name, row);
    }
    await asA(async (c) => {
      for (const x of tables) {
        // RLS is checked before NOT NULL and CHECK constraints, so a bare row is usually enough.
        let { err } = await attempt(c, `INSERT INTO ${q(x.name)} (workspace_id) VALUES ($1)`, [
          t.b.workspaceId,
        ]);
        // A BEFORE trigger runs first and can fail on the bare row (runs writes its first event),
        // so copy one of B's rows instead, under a new id so the trigger's own write succeeds.
        const row = sample.get(x.name);
        if (codeOf(err) !== '42501' && row !== undefined) {
          const copy = typeof row['id'] === 'string' ? { ...row, id: `${row['id']}_copy` } : row;
          ({ err } = await attempt(
            c,
            `INSERT INTO ${q(x.name)} SELECT * FROM jsonb_populate_record(NULL::${q(x.name)}, $1)`,
            [copy],
          ));
        }
        expect(codeOf(err), `${x.name}: ${messageOf(err)}`).toBe('42501');
        if (x.insertWs) expect(messageOf(err), x.name).toMatch(/row-level security policy/);
      }
    });
  });

  it("REQ-761: updates and deletes aimed at B's rows touch nothing", async () => {
    await asA(async (c) => {
      for (const x of tables) {
        if (x.updateWs) {
          const upd = await attempt(
            c,
            `UPDATE ${q(x.name)} SET workspace_id = workspace_id WHERE workspace_id = $1`,
            [t.b.workspaceId],
          );
          expect(upd, `${x.name}: ${messageOf(upd.err)}`).toEqual({ err: null, rows: 0 });
        }
        if (x.del) {
          const del = await attempt(c, `DELETE FROM ${q(x.name)} WHERE workspace_id = $1`, [
            t.b.workspaceId,
          ]);
          expect(del, `${x.name}: ${messageOf(del.err)}`).toEqual({ err: null, rows: 0 });
        }
      }
    });
  });

  it("REQ-761: an update can't move A's rows into B's workspace", async () => {
    await asA(async (c) => {
      const movable = tables.filter((x) => x.updateWs && x.aRows > 0);
      expect(movable.length).toBeGreaterThan(3);
      for (const x of movable) {
        const { err } = await attempt(
          c,
          `UPDATE ${q(x.name)} SET workspace_id = $2 WHERE workspace_id = $1`,
          [t.a.workspaceId, t.b.workspaceId],
        );
        expect(codeOf(err), `${x.name}: ${messageOf(err)}`).toBe('42501');
      }
    });
  });
});
