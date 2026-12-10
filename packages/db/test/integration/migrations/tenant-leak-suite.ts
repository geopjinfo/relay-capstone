import { randomBytes } from 'node:crypto';
import pg from 'pg';
import { afterAll, beforeAll, expect } from 'vitest';
import { WORKSPACE_SETTING } from '@relay/db';
import { createTestDatabase, type TestDatabase } from '../../../../../test/harness/test-db.js';
import { seedTwoTenants, type TwoTenants } from '../../../../../test/harness/two-tenant.js';

// The database leak suite (REQ-761), run once per database role: as a real LOGIN member of the
// role with tenant A's workspace set, every tenant table hides tenant B and refuses B's workspace
// or org on write. The tables come from the catalog, so a new one is covered the day it lands.
// Each test file writes its own describe and it calls: `vitest list` collects tests by reading
// the file, so titles registered from inside a helper drop out of the REQ-702 and REQ-204 pins.

export type LeakCommand = 'select' | 'insert' | 'update' | 'delete';

/** A table and the commands the role may use across workspaces, with the reason it must. */
export interface LeakException {
  readonly table: string;
  readonly commands: readonly LeakCommand[];
  readonly reason: string;
}

export interface LeakSuiteOptions {
  readonly role: 'relay_api' | 'relay_worker';
  readonly exceptions?: readonly LeakException[];
  /** A table the role may update, for the canary that swaps its policy for a read-only one. */
  readonly canary?: string;
  /**
   * Tables only a cross-workspace transaction of the role may read, so a scoped one sees none of
   * A's rows either; B's stay hidden all the same. Each with the reason.
   */
  readonly hiddenFromScoped?: readonly { readonly table: string; readonly reason: string }[];
  /** How many tables the role may move between workspaces by key, at least (the move check). */
  readonly minMovable?: number;
}

type Key = 'workspace_id' | 'org_id' | 'id';

interface TableInfo {
  readonly name: string;
  /** The column the tenant is keyed by: workspace, else org; `organizations` by its id. */
  readonly key: Key;
  readonly select: boolean;
  readonly insertKey: boolean;
  readonly updateKey: boolean;
  /** A column the role may update, or null when it may update none. */
  readonly updatable: string | null;
  readonly del: boolean;
  /** A's and B's rows as the owner sees them, below RLS. */
  readonly aRows: number;
  readonly bRows: number;
}

const q = (name: string): string => pg.escapeIdentifier(name);
const messageOf = (err: unknown): string => (err instanceof Error ? err.message : String(err));
const codeOf = (err: unknown): unknown =>
  typeof err === 'object' && err !== null && 'code' in err ? err.code : undefined;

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

/** The six checks, one per `it` in the role's test file, in this order (the suite runs unshuffled). */
export interface TenantLeakChecks {
  readonly catalog: () => void;
  readonly scopedRead: () => Promise<void>;
  readonly insertRefused: () => Promise<void>;
  readonly blindWrites: () => Promise<void>;
  readonly deleteAndMove: () => Promise<void>;
  readonly blindWriteCanary: () => Promise<void>;
}

/** Registers the role's setup and teardown hooks and returns its checks. */
export function tenantLeakChecks({
  role,
  exceptions = [],
  canary = 'secrets',
  hiddenFromScoped = [],
  minMovable = 4,
}: LeakSuiteOptions): TenantLeakChecks {
  const login = `${role}_leak_${randomBytes(4).toString('hex')}`;
  const password = randomBytes(12).toString('hex');
  /** A workspace with no rows anywhere: from it, any row a statement reaches is a leak. */
  const emptyWorkspace = `ws_empty_${randomBytes(4).toString('hex')}`;
  const roleLit = pg.escapeLiteral(role);

  let db: TestDatabase;
  let rolePool: pg.Pool;
  let t: TwoTenants;
  let tables: TableInfo[];

  const keyOf = (x: TableInfo, who: 'a' | 'b'): string =>
    x.key === 'workspace_id' ? t[who].workspaceId : t[who].orgId;
  const excepted = (x: TableInfo, cmd: LeakCommand): boolean =>
    exceptions.some((e) => e.table === x.name && e.commands.includes(cmd));

  /** Runs `fn` as the role's login with `workspace` set, always rolled back. */
  async function asRole<T>(workspace: string, fn: (c: pg.PoolClient) => Promise<T>): Promise<T> {
    const c = await rolePool.connect();
    try {
      await c.query('BEGIN');
      await c.query('SELECT set_config($1, $2, true)', [WORKSPACE_SETTING, workspace]);
      return await fn(c);
    } finally {
      await c.query('ROLLBACK');
      c.release();
    }
  }

  /**
   * Writes that read no column, from a workspace with no rows: a SELECT policy can't hide rows
   * from them, so only the policy for the write itself (or one for all commands) stops them.
   */
  async function blindWrites(x: TableInfo): Promise<{ update: unknown; del: unknown }> {
    return asRole(emptyWorkspace, async (c) => ({
      update:
        x.updatable === null || excepted(x, 'update')
          ? null
          : await attempt(c, `UPDATE ${q(x.name)} SET ${q(x.updatable)} = DEFAULT`, []),
      del:
        x.del && !excepted(x, 'delete') ? await attempt(c, `DELETE FROM ${q(x.name)}`, []) : null,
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
              has_table_privilege(${roleLit}, c.oid, 'SELECT') AS sel,
              has_column_privilege(${roleLit}, c.oid, k.key, 'INSERT') AS ins,
              has_column_privilege(${roleLit}, c.oid, k.key, 'UPDATE') AS upk,
              has_table_privilege(${roleLit}, c.oid, 'DELETE') AS del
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
           AND has_column_privilege(${roleLit}, a.attrelid, a.attname, 'UPDATE')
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

  const holdsCommand = (x: TableInfo, cmd: LeakCommand): boolean => {
    if (cmd === 'select') return x.select;
    if (cmd === 'insert') return x.insertKey;
    if (cmd === 'update') return x.updatable !== null;
    return x.del;
  };

  beforeAll(async () => {
    db = await createTestDatabase();
    await db.pool.query(`CREATE ROLE ${login} LOGIN PASSWORD '${password}' IN ROLE ${q(role)}`);
    const u = new URL(db.url);
    u.username = login;
    u.password = password;
    rolePool = new pg.Pool({ connectionString: u.toString(), max: 2 });
    rolePool.on('error', () => undefined);
    t = await seedTwoTenants(db.pool, { a: 'fresh' });
    tables = await loadTables();
  });

  afterAll(async () => {
    await rolePool.end();
    await db.pool.query(`DROP ROLE IF EXISTS ${login}`);
    await db.drop();
  });

  return {
    catalog: () => {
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
      // An exception must name a command the role holds on that table, or it is stale.
      for (const e of exceptions) {
        const x = tables.find((y) => y.name === e.table);
        for (const cmd of e.commands)
          expect(x !== undefined && holdsCommand(x, cmd), `${e.table} ${cmd}`).toBe(true);
      }
      // A hidden table is checked by the read test, so the role must read it and not be excepted.
      for (const hfs of hiddenFromScoped) {
        const x = tables.find((y) => y.name === hfs.table);
        expect(x?.select === true && !excepted(x, 'select'), hfs.table).toBe(true);
      }
      // A hidden table must hold rows of A's, or its zero would prove nothing.
      for (const hfs of hiddenFromScoped) {
        expect(tables.find((y) => y.name === hfs.table)?.aRows, hfs.table).toBeGreaterThan(0);
      }
    },

    scopedRead: async () => {
      await asRole(t.a.workspaceId, async (c) => {
        for (const x of tables.filter((y) => y.select && !excepted(y, 'select'))) {
          const other = await c.query<{ n: number }>(
            `SELECT count(*)::int AS n FROM ${q(x.name)} WHERE ${q(x.key)} IS DISTINCT FROM $1`,
            [keyOf(x, 'a')],
          );
          expect(other.rows[0]?.n, x.name).toBe(0);
          // A's own rows stay visible, so the zero above isn't an empty read; a table only the
          // role's cross-workspace transactions read shows a scoped one none at all.
          const own = await c.query<{ n: number }>(`SELECT count(*)::int AS n FROM ${q(x.name)}`);
          const hidden = hiddenFromScoped.some((hfs) => hfs.table === x.name);
          expect(own.rows[0]?.n, x.name).toBe(hidden ? 0 : x.aRows);
        }
      });
    },

    insertRefused: async () => {
      // Taken below RLS, before the role's session opens: one of B's rows per table, to copy.
      const sample = new Map<string, Record<string, unknown>>();
      for (const x of tables.filter((y) => y.bRows > 0)) {
        const r = await db.pool.query<{ row: Record<string, unknown> }>(
          `SELECT to_jsonb(x) AS row FROM ${q(x.name)} x WHERE ${q(x.key)} = $1 LIMIT 1`,
          [keyOf(x, 'b')],
        );
        const row = r.rows[0]?.row;
        if (row !== undefined) sample.set(x.name, row);
      }
      await asRole(t.a.workspaceId, async (c) => {
        for (const x of tables.filter((y) => !excepted(y, 'insert'))) {
          // RLS is checked before NOT NULL and CHECK constraints, so a bare row usually does.
          let { err } = await attempt(c, `INSERT INTO ${q(x.name)} (${q(x.key)}) VALUES ($1)`, [
            keyOf(x, 'b'),
          ]);
          // A BEFORE trigger runs first and can fail on the bare row (runs writes its first
          // event), so copy one of B's rows instead, under a new id so the trigger's write
          // succeeds. A bare insert that succeeded is a leak and is never retried.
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
          // Naming the table, so a trigger's refusal on another table can't stand in for it.
          if (x.insertKey) {
            expect(messageOf(err), x.name).toMatch(
              new RegExp(`row-level security policy (?:"\\w+" )?for table "${x.name}"`),
            );
          }
        }
      });
    },

    blindWrites: async () => {
      for (const x of tables) {
        const res = await blindWrites(x);
        if (res.update !== null)
          expect(res.update, `${x.name} update`).toEqual({ err: null, rows: 0 });
        if (res.del !== null) expect(res.del, `${x.name} delete`).toEqual({ err: null, rows: 0 });
      }
    },

    deleteAndMove: async () => {
      await asRole(t.a.workspaceId, async (c) => {
        for (const x of tables.filter((y) => y.del && !excepted(y, 'delete'))) {
          const del = await attempt(c, `DELETE FROM ${q(x.name)} WHERE ${q(x.key)} = $1`, [
            keyOf(x, 'b'),
          ]);
          expect(del, `${x.name}: ${messageOf(del.err)}`).toEqual({ err: null, rows: 0 });
        }
        const movable = tables.filter((x) => x.updateKey && x.aRows > 0 && !excepted(x, 'update'));
        expect(movable.length).toBeGreaterThanOrEqual(minMovable);
        for (const x of movable) {
          const { err } = await attempt(
            c,
            `UPDATE ${q(x.name)} SET ${q(x.key)} = $2 WHERE ${q(x.key)} = $1`,
            [keyOf(x, 'a'), keyOf(x, 'b')],
          );
          expect(codeOf(err), `${x.name}: ${messageOf(err)}`).toBe('42501');
        }
      });
    },

    blindWriteCanary: async () => {
      const target = tables.find((x) => x.name === canary);
      if (target === undefined) throw new Error(`canary table ${canary} is not a tenant table`);
      expect(target.updatable, canary).not.toBeNull();
      expect(excepted(target, 'update'), canary).toBe(false);
      // The role's restrictive all-commands policy on the table, whatever its name.
      const policy = await db.pool.query<{
        name: string;
        roles: number;
        expr: string;
        check: string | null;
      }>(
        `SELECT p.polname AS name, cardinality(p.polroles) AS roles,
                pg_get_expr(p.polqual, p.polrelid) AS expr,
                pg_get_expr(p.polwithcheck, p.polrelid) AS check
         FROM pg_policy p
         WHERE p.polrelid = $1::regclass AND NOT p.polpermissive AND p.polcmd = '*'
           AND ${roleLit}::regrole = ANY (p.polroles)`,
        [canary],
      );
      expect(policy.rows, `one restrictive policy for ${role} on ${canary}`).toHaveLength(1);
      const { name, roles, expr, check } = policy.rows[0] ?? {
        name: '',
        roles: 0,
        expr: '',
        check: null,
      };
      // The restore names only this role, so the policy must name only it too.
      expect(roles, name).toBe(1);
      expect(expr).toContain('workspace_id');
      const withCheck = check === null ? '' : ` WITH CHECK (${check})`;
      // Swap the all-commands policy for one that holds reads only, then put it back.
      await db.pool.query(
        `DROP POLICY ${q(name)} ON ${q(canary)};
         CREATE POLICY leak_read_only ON ${q(canary)} AS RESTRICTIVE FOR SELECT TO ${q(role)} USING (${expr})`,
      );
      try {
        const res = await blindWrites(target);
        expect(res.update).not.toBeNull();
        expect(res.update).not.toEqual({ err: null, rows: 0 });
      } finally {
        await db.pool.query(
          `DROP POLICY IF EXISTS leak_read_only ON ${q(canary)};
           CREATE POLICY ${q(name)} ON ${q(canary)} AS RESTRICTIVE TO ${q(role)} USING (${expr})${withCheck}`,
        );
      }
    },
  };
}
