import { randomBytes } from 'node:crypto';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { WORKSPACE_SETTING } from '@relay/db';
import { createTestDatabase, type TestDatabase } from '../../../../../test/harness/test-db.js';
import { seedTwoTenants, type TwoTenants } from '../../../../../test/harness/two-tenant.js';

// The database leak suite, api half (REQ-761): as a real LOGIN member of relay_api with tenant
// A's workspace set, every tenant table hides tenant B and refuses B's workspace or org on write.
// The tables come from the catalog, so a new one is covered the day its migration lands. The
// worker half waits on the worker running under RLS (REQ-714).

const API_LOGIN = `relay_api_leak_${randomBytes(4).toString('hex')}`;
const PASSWORD = randomBytes(12).toString('hex');
/** A workspace with no rows anywhere: from it, any row a statement reaches is a leak. */
const EMPTY_WORKSPACE = `ws_empty_${randomBytes(4).toString('hex')}`;

type Key = 'workspace_id' | 'org_id' | 'id';

interface TableInfo {
  readonly name: string;
  /** The column the tenant is keyed by: workspace, else org; `organizations` by its id. */
  readonly key: Key;
  readonly select: boolean;
  readonly insertKey: boolean;
  readonly updateKey: boolean;
  /** A column the api may update, or null when it may update none. */
  readonly updatable: string | null;
  readonly del: boolean;
  /** A's and B's rows as the owner sees them, below RLS. */
  readonly aRows: number;
  readonly bRows: number;
}

let db: TestDatabase;
let apiPool: pg.Pool;
let t: TwoTenants;
let tables: TableInfo[];

const q = (name: string): string => pg.escapeIdentifier(name);
const keyOf = (x: TableInfo, who: 'a' | 'b'): string =>
  x.key === 'workspace_id' ? t[who].workspaceId : t[who].orgId;

/** Runs `fn` as the api login with `workspace` set, always rolled back. */
async function asApi<T>(workspace: string, fn: (c: pg.PoolClient) => Promise<T>): Promise<T> {
  const c = await apiPool.connect();
  try {
    await c.query('BEGIN');
    await c.query('SELECT set_config($1, $2, true)', [WORKSPACE_SETTING, workspace]);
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

/**
 * Writes that read no column, from a workspace with no rows: a SELECT policy can't hide rows
 * from them, so only the policy for the write itself (or one for all commands) stops them.
 */
async function blindWrites(x: TableInfo): Promise<{ update: unknown; del: unknown }> {
  return asApi(EMPTY_WORKSPACE, async (c) => ({
    update:
      x.updatable === null
        ? null
        : await attempt(c, `UPDATE ${q(x.name)} SET ${q(x.updatable)} = DEFAULT`, []),
    del: x.del ? await attempt(c, `DELETE FROM ${q(x.name)}`, []) : null,
  }));
}

async function loadTables(): Promise<TableInfo[]> {
  const res = await db.pool.query<{
    name: string;
    key: Key;
    sel: boolean;
    ins: boolean;
    upk: boolean;
    del: boolean;
  }>(
    `SELECT c.relname AS name, k.key,
            has_table_privilege('relay_api', c.oid, 'SELECT') AS sel,
            has_column_privilege('relay_api', c.oid, k.key, 'INSERT') AS ins,
            has_column_privilege('relay_api', c.oid, k.key, 'UPDATE') AS upk,
            has_table_privilege('relay_api', c.oid, 'DELETE') AS del
     FROM pg_class c
     CROSS JOIN LATERAL (
       SELECT CASE
         WHEN EXISTS (SELECT 1 FROM pg_attribute a WHERE a.attrelid = c.oid
                        AND a.attname = 'workspace_id' AND NOT a.attisdropped) THEN 'workspace_id'
         WHEN EXISTS (SELECT 1 FROM pg_attribute a WHERE a.attrelid = c.oid
                        AND a.attname = 'org_id' AND NOT a.attisdropped) THEN 'org_id'
         WHEN c.relname = 'organizations' THEN 'id'
       END AS key) k
     WHERE c.relnamespace = current_schema()::regnamespace
       AND c.relkind IN ('r', 'p') AND NOT c.relispartition AND k.key IS NOT NULL
     ORDER BY 1`,
  );
  const out: TableInfo[] = [];
  for (const r of res.rows) {
    const upd = await db.pool.query<{ attname: string }>(
      `SELECT a.attname FROM pg_attribute a
       WHERE a.attrelid = $1::regclass AND a.attnum > 0 AND NOT a.attisdropped
         AND has_column_privilege('relay_api', a.attrelid, a.attname, 'UPDATE')
       ORDER BY a.attnum LIMIT 1`,
      [r.name],
    );
    const base: TableInfo = {
      name: r.name,
      key: r.key,
      select: r.sel,
      insertKey: r.ins,
      updateKey: r.upk,
      updatable: upd.rows[0]?.attname ?? null,
      del: r.del,
      aRows: 0,
      bRows: 0,
    };
    const counts = await db.pool.query<{ a: number; b: number }>(
      `SELECT count(*) FILTER (WHERE ${q(r.key)} = $1)::int AS a,
              count(*) FILTER (WHERE ${q(r.key)} = $2)::int AS b
       FROM ${q(r.name)}`,
      [keyOf(base, 'a'), keyOf(base, 'b')],
    );
    out.push({ ...base, aRows: counts.rows[0]?.a ?? 0, bRows: counts.rows[0]?.b ?? 0 });
  }
  return out;
}

beforeAll(async () => {
  db = await createTestDatabase();
  await db.pool.query(`CREATE ROLE ${API_LOGIN} LOGIN PASSWORD '${PASSWORD}' IN ROLE relay_api`);
  const u = new URL(db.url);
  u.username = API_LOGIN;
  u.password = PASSWORD;
  apiPool = new pg.Pool({ connectionString: u.toString(), max: 2 });
  apiPool.on('error', () => undefined);
  t = await seedTwoTenants(db.pool, { a: 'fresh' });
  tables = await loadTables();
});

afterAll(async () => {
  await apiPool.end();
  await db.pool.query(`DROP ROLE IF EXISTS ${API_LOGIN}`);
  await db.drop();
});

describe('database leak suite, api role', { shuffle: false }, () => {
  it('REQ-761: the catalog lists the tenant tables and the fixture gave B rows to probe', () => {
    expect(tables.length).toBeGreaterThan(80);
    const names = tables.map((x) => x.name);
    for (const org of ['organizations', 'workspaces', 'org_memberships', 'org_settings']) {
      expect(names, org).toContain(org);
    }
    const withB = tables.filter((x) => x.bRows > 0).map((x) => x.name);
    // The fixture's kinds (REQ-704); the rest are checked on write and as empty reads.
    for (const name of ['workflows', 'runs', 'steps', 'approvals', 'secrets', 'connections']) {
      expect(withB, name).toContain(name);
    }
  });

  it("REQ-761: with A's workspace set, every readable tenant table returns only A's rows", async () => {
    await asApi(t.a.workspaceId, async (c) => {
      for (const x of tables.filter((y) => y.select)) {
        const other = await c.query<{ n: number }>(
          `SELECT count(*)::int AS n FROM ${q(x.name)} WHERE ${q(x.key)} IS DISTINCT FROM $1`,
          [keyOf(x, 'a')],
        );
        expect(other.rows[0]?.n, x.name).toBe(0);
        // A's own rows stay visible, so the zero above isn't an empty read.
        const own = await c.query<{ n: number }>(`SELECT count(*)::int AS n FROM ${q(x.name)}`);
        expect(own.rows[0]?.n, x.name).toBe(x.aRows);
      }
    });
  });

  it("REQ-761: an insert carrying B's workspace or org is refused by the table's RLS policy", async () => {
    // Taken below RLS, before the api session opens: one of B's rows per table, to copy from.
    const sample = new Map<string, Record<string, unknown>>();
    for (const x of tables.filter((y) => y.bRows > 0)) {
      const r = await db.pool.query<{ row: Record<string, unknown> }>(
        `SELECT to_jsonb(x) AS row FROM ${q(x.name)} x WHERE ${q(x.key)} = $1 LIMIT 1`,
        [keyOf(x, 'b')],
      );
      const row = r.rows[0]?.row;
      if (row !== undefined) sample.set(x.name, row);
    }
    await asApi(t.a.workspaceId, async (c) => {
      for (const x of tables) {
        // RLS is checked before NOT NULL and CHECK constraints, so a bare row is usually enough.
        let { err } = await attempt(c, `INSERT INTO ${q(x.name)} (${q(x.key)}) VALUES ($1)`, [
          keyOf(x, 'b'),
        ]);
        // A BEFORE trigger runs first and can fail on the bare row (runs writes its first event),
        // so copy one of B's rows instead, under a new id so the trigger's own write succeeds.
        // A bare insert that succeeded is a leak and is never retried.
        const row = sample.get(x.name);
        if (err !== null && codeOf(err) !== '42501' && row !== undefined) {
          const copy = typeof row['id'] === 'string' ? { ...row, id: `${row['id']}_copy` } : row;
          ({ err } = await attempt(
            c,
            `INSERT INTO ${q(x.name)} SELECT * FROM jsonb_populate_record(NULL::${q(x.name)}, $1)`,
            [copy],
          ));
        }
        expect(codeOf(err), `${x.name}: ${messageOf(err)}`).toBe('42501');
        // Naming the table, so a trigger's refusal on some other table can't stand in for it.
        if (x.insertKey) {
          expect(messageOf(err), x.name).toMatch(
            new RegExp(`row-level security policy (?:"\\w+" )?for table "${x.name}"`),
          );
        }
      }
    });
  });

  it('REQ-761: from an empty workspace, writes that read no column reach no row', async () => {
    for (const x of tables) {
      const res = await blindWrites(x);
      if (res.update !== null)
        expect(res.update, `${x.name} update`).toEqual({ err: null, rows: 0 });
      if (res.del !== null) expect(res.del, `${x.name} delete`).toEqual({ err: null, rows: 0 });
    }
  });

  it("REQ-761: with A's workspace set, a delete aimed at B touches nothing and an update can't move A's rows into B", async () => {
    await asApi(t.a.workspaceId, async (c) => {
      for (const x of tables.filter((y) => y.del)) {
        const del = await attempt(c, `DELETE FROM ${q(x.name)} WHERE ${q(x.key)} = $1`, [
          keyOf(x, 'b'),
        ]);
        expect(del, `${x.name}: ${messageOf(del.err)}`).toEqual({ err: null, rows: 0 });
      }
      const movable = tables.filter((x) => x.updateKey && x.aRows > 0);
      expect(movable.length).toBeGreaterThan(3);
      for (const x of movable) {
        const { err } = await attempt(
          c,
          `UPDATE ${q(x.name)} SET ${q(x.key)} = $2 WHERE ${q(x.key)} = $1`,
          [keyOf(x, 'a'), keyOf(x, 'b')],
        );
        expect(codeOf(err), `${x.name}: ${messageOf(err)}`).toBe('42501');
      }
    });
  });

  it('REQ-761: the blind-write probe catches a table whose policy covers reads but not writes', async () => {
    const secrets = tables.find((x) => x.name === 'secrets');
    expect(secrets?.updatable).not.toBeNull();
    if (secrets === undefined) return;
    const policy = await db.pool.query<{ expr: string; check: string }>(
      `SELECT pg_get_expr(polqual, polrelid) AS expr, pg_get_expr(polwithcheck, polrelid) AS check
       FROM pg_policy
       WHERE polrelid = 'secrets'::regclass AND polname = 'secrets_api_workspace'`,
    );
    const expr = policy.rows[0]?.expr ?? '';
    const check = policy.rows[0]?.check ?? '';
    expect(expr).toContain('workspace_id');
    // Swap the all-commands policy for one that holds reads only, then put it back.
    await db.pool.query(
      `DROP POLICY secrets_api_workspace ON secrets;
       CREATE POLICY secrets_read_only ON secrets AS RESTRICTIVE FOR SELECT TO relay_api USING (${expr})`,
    );
    try {
      const res = await blindWrites(secrets);
      expect(res.update).not.toEqual({ err: null, rows: 0 });
    } finally {
      await db.pool.query(
        `DROP POLICY IF EXISTS secrets_read_only ON secrets;
         CREATE POLICY secrets_api_workspace ON secrets AS RESTRICTIVE TO relay_api
           USING (${expr}) WITH CHECK (${check})`,
      );
    }
  });
});
