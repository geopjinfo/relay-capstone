import pg from 'pg';
import { z } from 'zod';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  exportOrgBundle,
  ORG_EXPORT_EXCLUDED,
  ORG_EXPORT_INCLUDED,
  ORG_EXPORT_USER_COLUMNS,
  orgExportCatalog,
  UnknownOrgExportError,
  verifyOrgBundle,
} from '../../../src/repositories/org-export-repository.js';
import { seedTwoTenants, type TwoTenants } from '../../../../../test/harness/two-tenant.js';
import { createTestDatabase, type TestDatabase } from '../../../../../test/harness/test-db.js';

interface BundleRow {
  readonly t: string;
  readonly r: Record<string, unknown>;
}

let db: TestDatabase;
let tenants: TwoTenants;
let lines: string[];

async function bundle(orgId: string, afterCount?: () => Promise<void>): Promise<string[]> {
  const out: string[] = [];
  await exportOrgBundle(
    db.pool,
    orgId,
    (line) => {
      out.push(line);
      return Promise.resolve();
    },
    afterCount === undefined ? {} : { afterCount },
  );
  return out;
}

const BundleRowSchema = z.object({ t: z.string(), r: z.record(z.string(), z.unknown()) });

const rowsOf = (all: readonly string[]): BundleRow[] =>
  all.slice(1, -1).map((line) => BundleRowSchema.parse(JSON.parse(line)));

const textOf = (all: readonly string[]): string => `${all.join('\n')}\n`;

beforeAll(async () => {
  db = await createTestDatabase();
  tenants = await seedTwoTenants(db.pool, { a: 'fresh' });
  // A nested folder whose id sorts before its parent's, so only a parent-first order is right.
  await db.pool.query(
    `INSERT INTO projects (id, workspace_id, name) VALUES ('prj_zz_parent', $1, 'Parent')`,
    [tenants.a.workspaceId],
  );
  await db.pool.query(
    `INSERT INTO projects (id, workspace_id, name, parent_id)
     VALUES ('prj_aa_child', $1, 'Child', 'prj_zz_parent')`,
    [tenants.a.workspaceId],
  );
  // A workspace-only member, and someone who left but still shows as the run's trigger.
  await db.pool.query(
    `INSERT INTO users (id, email, display_name) VALUES
       ('usr_ws_only', 'ws-only@example.test', 'Workspace only'),
       ('usr_gone', 'gone@example.test', 'Gone')`,
  );
  await db.pool.query(
    `INSERT INTO workspace_memberships (workspace_id, user_id, role) VALUES ($1, 'usr_ws_only', 'viewer')`,
    [tenants.a.workspaceId],
  );
  await db.pool.query(`UPDATE runs SET triggered_by_user_id = 'usr_gone' WHERE id = $1`, [
    tenants.a.runId,
  ]);
  // A bigint past 2^53, which a JavaScript number would round to ...992.
  await db.pool.query(
    `INSERT INTO jobs (run_id, workspace_id, state, lease_version) VALUES ($1, $2, 'parked', $3)
     ON CONFLICT (run_id) DO UPDATE SET lease_version = EXCLUDED.lease_version`,
    [tenants.a.runId, tenants.a.workspaceId, '9007199254740993'],
  );
  lines = await bundle(tenants.a.orgId);
});

afterAll(async () => {
  await db.drop();
});

describe('org export (REQ-769)', () => {
  it('REQ-769: the bundle holds every row of the org and not one row of another org', async () => {
    const header = verifyOrgBundle(textOf(lines));
    const rows = rowsOf(lines);
    const b = tenants.b;
    for (const line of lines.slice(1, -1)) {
      for (const foreign of [
        b.orgId,
        b.workspaceId,
        b.userId,
        b.userEmail,
        b.runId,
        b.workflowId,
      ]) {
        expect(line).not.toContain(foreign);
      }
    }
    // Counted again here, apart from the export's own filter.
    for (const t of header.tables) {
      if (t.name === 'organizations' || t.name === 'users') continue;
      const cols = await db.pool.query<{ column_name: string }>(
        `SELECT column_name FROM information_schema.columns
          WHERE table_schema = current_schema() AND table_name = $1
            AND column_name IN ('workspace_id', 'org_id')`,
        [t.name],
      );
      const params: string[] = [];
      const where = cols.rows
        .map((c) => {
          params.push(c.column_name === 'org_id' ? tenants.a.orgId : tenants.a.workspaceId);
          return `${c.column_name} = $${String(params.length)}`;
        })
        .join(' OR ');
      const counted = await db.pool.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM "${t.name}" WHERE ${where}`,
        params,
      );
      expect({ table: t.name, rows: rows.filter((r) => r.t === t.name).length }).toEqual({
        table: t.name,
        rows: counted.rows[0]?.n,
      });
    }
    expect(rows.filter((r) => r.t === 'organizations').map((r) => r.r['id'])).toEqual([
      tenants.a.orgId,
    ]);
    expect(rows.some((r) => r.t === 'runs' && r.r['id'] === tenants.a.runId)).toBe(true);
    // Wrapped keys go out exactly as stored, never unwrapped.
    const stored = await db.pool.query<{ row: Record<string, unknown> }>(
      'SELECT to_jsonb(k) AS row FROM workspace_keys k WHERE workspace_id = $1',
      [tenants.a.workspaceId],
    );
    expect(stored.rows.length).toBeGreaterThan(0);
    expect(rows.filter((r) => r.t === 'workspace_keys').map((r) => r.r)).toEqual(
      stored.rows.map((r) => r.row),
    );
  });

  it('REQ-769: numbers go out exactly as Postgres holds them', () => {
    const job = lines.find((l) => l.startsWith('{"t":"jobs",'));
    expect(job).toContain('"lease_version": 9007199254740993');
  });

  it('REQ-769: the header and trailer check the file, and a cut or edited file fails', () => {
    const header = verifyOrgBundle(textOf(lines));
    expect(header).toMatchObject({
      format: 'relay-org-export',
      version: 1,
      org_id: tenants.a.orgId,
    });
    expect(header.exported_at).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/);
    expect(JSON.parse(lines.at(-1) ?? '')).toMatchObject({ end: true, rows: lines.length - 2 });

    const cut = [...lines.slice(0, -2), lines.at(-1) ?? ''];
    expect(() => verifyOrgBundle(textOf(cut))).toThrow();
    const at = lines.findIndex((l, i) => i > 0 && l.includes(tenants.a.orgId));
    const edited = lines.map((l, i) => (i === at ? l.replace(tenants.a.orgId, 'org_other') : l));
    expect(() => verifyOrgBundle(textOf(edited))).toThrow(/checksum/);
    expect(() => verifyOrgBundle(textOf(lines.slice(0, -1)))).toThrow();
  });

  it('REQ-769: accounts travel without a password, TOTP secret, session or identity', () => {
    const rows = rowsOf(lines);
    const users = rows.filter((r) => r.t === 'users');
    expect(users.map((u) => u.r['id']).sort()).toEqual(
      [tenants.a.userId, 'usr_gone', 'usr_ws_only'].sort(),
    );
    for (const u of users) {
      expect(Object.keys(u.r).sort()).toEqual([...ORG_EXPORT_USER_COLUMNS].sort());
    }
    const names = new Set(rows.map((r) => r.t));
    for (const t of ['user_credentials', 'sessions', 'user_identities', 'totp_enrolments']) {
      expect(names.has(t)).toBe(false);
    }
  });

  it('REQ-769: every tenant table is in exactly one of the travel and stay lists', async () => {
    const catalog = await orgExportCatalog(db.pool);
    const excluded = ORG_EXPORT_EXCLUDED.map((e) => e.name);
    const included = [...ORG_EXPORT_INCLUDED];
    // A new tenant table fails here until someone puts it in one list.
    expect(
      catalog.tenantTables.filter((t) => !included.includes(t) && !excluded.includes(t)),
    ).toEqual([]);
    expect(included.filter((t) => excluded.includes(t))).toEqual([]);
    expect([...included, ...excluded].filter((t) => !catalog.tenantTables.includes(t))).toEqual([]);
    expect(new Set(included).size).toBe(included.length);
    expect(new Set(excluded).size).toBe(excluded.length);
    for (const e of ORG_EXPORT_EXCLUDED) expect(e.reason.length).toBeGreaterThan(10);
    expect(catalog.exported).toEqual(['organizations', 'users', ...included].sort());
  });

  it('REQ-769: an undecided tenant table stops the export before it writes', async () => {
    const other = await createTestDatabase();
    try {
      const seeded = await seedTwoTenants(other.pool, { a: 'fresh' });
      await other.pool.query('CREATE TABLE undecided_things (workspace_id text, note text)');
      const out: string[] = [];
      await expect(
        exportOrgBundle(other.pool, seeded.a.orgId, (line) => {
          out.push(line);
          return Promise.resolve();
        }),
      ).rejects.toThrow(/undecided_things/);
      expect(out).toEqual([]);
    } finally {
      await other.drop();
    }
  });

  it('REQ-769: a row comes after every row it refers to by a foreign key', async () => {
    const fks = await db.pool.query<{
      child: string;
      parent: string;
      child_columns: string[];
      parent_columns: string[];
    }>(
      `SELECT ch.relname AS child, pa.relname AS parent,
              array_agg(ca.attname::text ORDER BY k.ord) AS child_columns,
              array_agg(pc.attname::text ORDER BY k.ord) AS parent_columns
         FROM pg_constraint con
         JOIN pg_class ch ON ch.oid = con.conrelid
         JOIN pg_class pa ON pa.oid = con.confrelid
         CROSS JOIN unnest(con.conkey, con.confkey) WITH ORDINALITY AS k(c, p, ord)
         JOIN pg_attribute ca ON ca.attrelid = con.conrelid AND ca.attnum = k.c
         JOIN pg_attribute pc ON pc.attrelid = con.confrelid AND pc.attnum = k.p
        WHERE con.contype = 'f' AND NOT con.condeferrable AND con.conparentid = 0
        GROUP BY con.oid, ch.relname, pa.relname`,
    );
    const rows = rowsOf(lines);
    const keyOf = (r: Record<string, unknown>, cols: readonly string[]): string =>
      JSON.stringify(cols.map((c) => r[c]));
    const late: string[] = [];
    const missing: string[] = [];
    const outside = new Set<string>();
    let checked = 0;
    for (const fk of fks.rows) {
      const at = new Map<string, number>();
      rows.forEach((r, i) => {
        if (r.t === fk.parent) at.set(keyOf(r.r, fk.parent_columns), i);
      });
      const parentTravels = rows.some((r) => r.t === fk.parent);
      rows.forEach((r, i) => {
        if (r.t !== fk.child) return;
        // A column the bundle leaves out (a user's last workspace) or a null refers to nothing.
        if (fk.child_columns.some((c) => r.r[c] === undefined || r.r[c] === null)) return;
        if (!parentTravels) {
          outside.add(`${fk.child}->${fk.parent}`);
          return;
        }
        const parentAt = at.get(keyOf(r.r, fk.child_columns));
        if (parentAt === undefined) {
          missing.push(`${fk.child}->${fk.parent} ${keyOf(r.r, fk.child_columns)}`);
          return;
        }
        // A sealed connection version names itself; a row can't come before itself.
        if (parentAt === i) return;
        checked++;
        if (parentAt >= i) late.push(`${fk.child}->${fk.parent} ${keyOf(r.r, fk.child_columns)}`);
      });
    }
    expect(late).toEqual([]);
    expect(missing).toEqual([]);
    // Prices are the install's global catalog, not the org's; import checks they exist.
    expect([...outside].filter((ref) => ref !== 'ai_cost_ledger->ai_prices')).toEqual([]);
    expect(checked).toBeGreaterThan(5);
    const projects = rows.filter((r) => r.t === 'projects').map((r) => r.r['id']);
    expect(projects.indexOf('prj_zz_parent')).toBeLessThan(projects.indexOf('prj_aa_child'));
  });

  it('REQ-769: the export is one snapshot: a row committed while it runs is not in it', async () => {
    const other = new pg.Pool({ connectionString: db.url, max: 1 });
    other.on('error', () => undefined);
    try {
      const during = await bundle(tenants.a.orgId, async () => {
        await other.query(
          `INSERT INTO projects (id, workspace_id, name) VALUES ('prj_written_during', $1, 'Late')`,
          [tenants.a.workspaceId],
        );
      });
      expect(() => verifyOrgBundle(textOf(during))).not.toThrow();
      expect(textOf(during)).not.toContain('prj_written_during');
      expect(textOf(await bundle(tenants.a.orgId))).toContain('prj_written_during');
    } finally {
      await other.end();
    }
  });

  it('REQ-769: an unknown org writes nothing', async () => {
    const out: string[] = [];
    await expect(
      exportOrgBundle(db.pool, 'org_nobody', (line) => {
        out.push(line);
        return Promise.resolve();
      }),
    ).rejects.toBeInstanceOf(UnknownOrgExportError);
    expect(out).toEqual([]);
  });

  it('REQ-769: the header names the last applied migration and each workspace seal head', async () => {
    const header = verifyOrgBundle(textOf(lines));
    const last = await db.pool.query<{ name: string }>(
      'SELECT name FROM pgmigrations ORDER BY id DESC LIMIT 1',
    );
    expect(header.migration).toBe(last.rows[0]?.name);
    await db.pool.query(
      `INSERT INTO audit_seals (workspace_id, seq, tx_from, tx_to, event_count, first_id, last_id,
                                prev_hash, hash)
       VALUES ($1, 1, '1', '2', 1, 1, 1, NULL, decode(repeat('ab', 32), 'hex'))`,
      [tenants.a.workspaceId],
    );
    const sealed = verifyOrgBundle(textOf(await bundle(tenants.a.orgId)));
    expect(sealed.audit_heads).toEqual([
      { workspace_id: tenants.a.workspaceId, seq: 1, hash: 'ab'.repeat(32) },
    ]);
    expect(sealed.tables.some((t) => t.name === 'audit_seals')).toBe(false);
  });
});
