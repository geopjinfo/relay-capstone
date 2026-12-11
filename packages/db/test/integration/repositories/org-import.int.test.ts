import { createHash } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { exportOrgBundle } from '../../../src/repositories/org-export-repository.js';
import {
  importOrgBundle,
  OrgImportError,
  type OrgImportMode,
} from '../../../src/repositories/org-import-repository.js';
import { seedTwoTenants, type TwoTenants } from '../../../../../test/harness/two-tenant.js';
import { createTestDatabase, type TestDatabase } from '../../../../../test/harness/test-db.js';

let source: TestDatabase;
let target: TestDatabase;
let tenants: TwoTenants;
let lines: string[];

const RowLine = z.object({ t: z.string(), r: z.record(z.string(), z.unknown()) });
const Header = z.looseObject({
  tables: z.array(z.object({ name: z.string(), rows: z.number() })),
});

async function bundleOf(db: TestDatabase, orgId: string): Promise<string[]> {
  const out: string[] = [];
  await exportOrgBundle(db.pool, orgId, (line) => {
    out.push(line);
    return Promise.resolve();
  });
  return out;
}

async function* feed(all: readonly string[]): AsyncGenerator<string> {
  for (const line of all) {
    await Promise.resolve();
    yield line;
  }
}

const load = (db: TestDatabase, all: readonly string[], mode: OrgImportMode = 'fresh') =>
  importOrgBundle(db.pool, feed(all), { mode, actor: 'test-operator' });

/** Re-signs an edited bundle, as someone who meant to change it would. */
function resign(all: readonly string[]): string[] {
  const body = all.slice(0, -1);
  const hash = createHash('sha256');
  for (const line of body) hash.update(`${line}\n`);
  return [
    ...body,
    JSON.stringify({ end: true, rows: body.length - 1, sha256: hash.digest('hex') }),
  ];
}

const EMBEDDING = `[${Array.from({ length: 1536 }, (_, i) => (i === 0 ? '0.5' : '0')).join(',')}]`;

async function count(db: TestDatabase, sql: string, params: unknown[] = []): Promise<number> {
  const res = await db.pool.query<{ n: number }>(`SELECT (${sql})::int AS n`, params);
  return res.rows[0]?.n ?? -1;
}

/** Each table's rows of the org, keyed for comparison without the ids an install generates. */
async function contentOf(db: TestDatabase, orgId: string): Promise<Map<string, string[]>> {
  const all = await bundleOf(db, orgId);
  const out = new Map<string, string[]>();
  const generated = new Set(['id', 'seq', 'tx_id', 'document_id']);
  for (const line of all.slice(1, -1)) {
    const { t, r } = RowLine.parse(JSON.parse(line));
    if (t === 'audit_events' || t === 'org_suspensions') continue;
    const kept = Object.fromEntries(
      Object.entries(r).filter(([k]) => !(generated.has(k) && typeof r[k] === 'number')),
    );
    const list = out.get(t) ?? [];
    list.push(JSON.stringify(kept));
    out.set(t, list);
  }
  for (const list of out.values()) list.sort();
  return out;
}

beforeAll(async () => {
  source = await createTestDatabase();
  target = await createTestDatabase();
  tenants = await seedTwoTenants(source.pool, { a: 'fresh' });
  const ws = tenants.a.workspaceId;
  // A document and its chunk: the document's id is generated, so the chunk must follow it.
  await source.pool.query(
    `INSERT INTO knowledge_bases (workspace_id, name, embedding_model) VALUES ($1, 'faq', 'mock')`,
    [ws],
  );
  // Burn a few ids so the source's document id can't match the target's first one by luck.
  for (let i = 0; i < 3; i++) {
    await source.pool.query(
      `INSERT INTO kb_documents (workspace_id, kb_name, title, bytes, chunk_count)
       VALUES ($1, 'faq', 'gone', 1, 1)`,
      [ws],
    );
  }
  await source.pool.query(`DELETE FROM kb_documents WHERE title = 'gone'`);
  const doc = await source.pool.query<{ id: string }>(
    `INSERT INTO kb_documents (workspace_id, kb_name, title, bytes, chunk_count)
     VALUES ($1, 'faq', 'Refunds', 10, 1) RETURNING id::text`,
    [ws],
  );
  await source.pool.query(
    `INSERT INTO kb_chunks (workspace_id, kb_name, document_id, seq, text, embedding)
     VALUES ($1, 'faq', $2, 0, 'Refunds take five days.', $3::vector)`,
    [ws, doc.rows[0]?.id, EMBEDDING],
  );
  // A leased job past 2^53 on its lease: the number must survive, and the lease must not.
  await source.pool.query(
    `INSERT INTO jobs (run_id, workspace_id, state, lease_owner, lease_expires_at, lease_version)
     VALUES ($1, $2, 'leased', 'source-worker', now() + interval '1 minute', $3)
     ON CONFLICT (run_id) DO UPDATE SET state = 'leased', lease_owner = 'source-worker',
       lease_expires_at = now() + interval '1 minute', lease_version = EXCLUDED.lease_version`,
    [tenants.a.runId, tenants.a.workspaceId, '9007199254740993'],
  );
  lines = await bundleOf(source, tenants.a.orgId);
});

afterAll(async () => {
  await source.drop();
  await target.drop();
});

describe('org import (REQ-769)', () => {
  it('REQ-769: a fresh import brings every row of the org and lands it suspended', async () => {
    const result = await load(target, lines);
    expect(result).toMatchObject({ orgId: tenants.a.orgId, mode: 'fresh', usersReused: 0 });
    expect(result.rows).toBe(lines.length - 2);

    const job = await target.pool.query<{ state: string; owner: string | null; version: string }>(
      `SELECT state, lease_owner AS owner, lease_version::text AS version FROM jobs WHERE run_id = $1`,
      [tenants.a.runId],
    );
    expect(job.rows).toEqual([{ state: 'ready', owner: null, version: '9007199254740994' }]);

    // The same rows come out of the target as went in, apart from ids the target generates and
    // the lease the source's worker held.
    const before = await contentOf(source, tenants.a.orgId);
    const after = await contentOf(target, tenants.a.orgId);
    before.delete('jobs');
    after.delete('jobs');
    expect([...after.keys()].sort()).toEqual([...before.keys()].sort());
    for (const [table, rows] of before)
      expect({ table, rows: after.get(table) }).toEqual({ table, rows });

    expect(
      await count(target, 'SELECT count(*) FROM org_suspensions WHERE org_id = $1', [
        tenants.a.orgId,
      ]),
    ).toBe(1);
    const chunk = await target.pool.query<{ ok: boolean }>(
      `SELECT c.document_id = d.id AS ok FROM kb_chunks c
         JOIN kb_documents d ON d.title = 'Refunds' AND d.workspace_id = c.workspace_id`,
    );
    expect(chunk.rows).toEqual([{ ok: true }]);
    const imported = await target.pool.query<{ summary: Record<string, unknown> }>(
      `SELECT summary FROM audit_events WHERE action = 'org_imported' AND target_id = $1`,
      [tenants.a.orgId],
    );
    expect(imported.rows).toHaveLength(1);
    const header = z.looseObject({ exported_at: z.string() }).parse(JSON.parse(lines[0] ?? '{}'));
    expect(imported.rows[0]?.summary).toMatchObject({
      mode: 'fresh',
      bundle_sha256: result.sha256,
      exported_at: header.exported_at,
    });
    expect(
      await count(target, 'SELECT count(*) FROM org_claim_marks WHERE org_id = $1', [
        tenants.a.orgId,
      ]),
    ).toBe(1);
    // Imported history carries this install's transaction id, so the next seal covers it.
    const txs = await target.pool.query<{ fresh: boolean }>(
      `SELECT bool_and(tx_id >= (SELECT min(tx_id) FROM audit_events WHERE action = 'org_imported'))
              AS fresh FROM audit_events WHERE org_id = $1`,
      [tenants.a.orgId],
    );
    expect(txs.rows[0]?.fresh).toBe(true);
    // Nothing of tenant B travels.
    expect(
      await count(target, 'SELECT count(*) FROM organizations WHERE id = $1', [tenants.b.orgId]),
    ).toBe(0);
  });

  it('REQ-769: a second fresh import of the same org is refused and writes nothing', async () => {
    const runs = await count(target, 'SELECT count(*) FROM runs');
    await expect(load(target, lines)).rejects.toThrow(/already on this install/);
    expect(await count(target, 'SELECT count(*) FROM runs')).toBe(runs);
  });

  it('REQ-769: a cut, edited or other-migration bundle is refused before commit', async () => {
    const other = await createTestDatabase();
    try {
      const cut = lines.slice(0, -3);
      await expect(load(other, cut)).rejects.toThrow(OrgImportError);
      const at = lines.findIndex((l, i) => i > 0 && l.startsWith('{"t":"workflows",'));
      const edited = lines.map((l, i) => (i === at ? l.replace('"name": "', '"name": "x') : l));
      expect(edited).not.toEqual(lines);
      await expect(load(other, edited)).rejects.toThrow(/checksum/);
      const header = Header.parse(JSON.parse(lines[0] ?? '{}'));
      const older = resign([
        JSON.stringify({ ...header, migration: '0001_initial' }),
        ...lines.slice(1),
      ]);
      await expect(load(other, older)).rejects.toThrow(/migration 0001_initial/);
      expect(
        await count(other, 'SELECT count(*) FROM organizations WHERE id = $1', [tenants.a.orgId]),
      ).toBe(0);
    } finally {
      await other.drop();
    }
  });

  it('REQ-769: a row that points outside the bundle rolls the import back', async () => {
    const other = await createTestDatabase();
    try {
      const broken = resign(
        lines
          .filter((l) => !l.startsWith('{"t":"workflows",'))
          .map((l, i) => {
            if (i !== 0) return l;
            const h = Header.parse(JSON.parse(l));
            return JSON.stringify({ ...h, tables: h.tables.filter((t) => t.name !== 'workflows') });
          }),
      );
      await expect(load(other, broken)).rejects.toThrow(/points at a workflows row/);
      expect(await count(other, 'SELECT count(*) FROM runs')).toBe(0);
    } finally {
      await other.drop();
    }
  });

  it('REQ-769: replace refuses an org that is not suspended or still has leased work', async () => {
    await expect(load(source, lines, 'replace')).rejects.toThrow(/suspend org/);
    const other = await createTestDatabase();
    try {
      await expect(load(other, lines, 'replace')).rejects.toThrow(/not on this install/);
      await load(other, lines);
      // Lands suspended, so it can be replaced at once.
      await expect(load(other, lines, 'replace')).resolves.toMatchObject({ mode: 'replace' });
    } finally {
      await other.drop();
    }
  });
});

describe('org restore with replace (REQ-769, REQ-782)', () => {
  it('REQ-769: replace puts the org back as exported and leaves other orgs alone', async () => {
    const db = await createTestDatabase();
    try {
      const seeded = await seedTwoTenants(db.pool, { a: 'fresh' });
      const saved = await bundleOf(db, seeded.a.orgId);
      const before = await contentOf(db, seeded.a.orgId);
      const otherBefore = await contentOf(db, seeded.b.orgId);
      const auditBefore = await count(db, 'SELECT count(*) FROM audit_events WHERE org_id = $1', [
        seeded.a.orgId,
      ]);

      // The damage a restore is for: a workflow and its runs gone, a setting changed.
      await db.pool.query(
        `INSERT INTO org_suspensions (org_id, reason, suspended_by)
                           VALUES ($1, 'restore', 'test')`,
        [seeded.a.orgId],
      );
      await db.pool.query('DELETE FROM approvals WHERE workspace_id = $1', [seeded.a.workspaceId]);
      await db.pool.query('DELETE FROM jobs WHERE workspace_id = $1', [seeded.a.workspaceId]);
      await db.pool.query('DELETE FROM steps WHERE workspace_id = $1', [seeded.a.workspaceId]);
      await db.pool.query('DELETE FROM run_events WHERE workspace_id = $1', [seeded.a.workspaceId]);
      await db.pool.query('DELETE FROM runs WHERE workspace_id = $1', [seeded.a.workspaceId]);
      await db.pool.query(`UPDATE organizations SET name = 'Broken' WHERE id = $1`, [
        seeded.a.orgId,
      ]);

      const result = await load(db, saved, 'replace');
      expect(result).toMatchObject({ mode: 'replace', orgId: seeded.a.orgId });
      expect(await contentOf(db, seeded.a.orgId)).toEqual(before);
      expect(await contentOf(db, seeded.b.orgId)).toEqual(otherBefore);
      // The install's own audit trail stays, plus one row saying what happened.
      expect(
        await count(db, 'SELECT count(*) FROM audit_events WHERE org_id = $1', [seeded.a.orgId]),
      ).toBe(auditBefore + 1);
      expect(
        await count(db, 'SELECT count(*) FROM org_suspensions WHERE org_id = $1', [seeded.a.orgId]),
      ).toBe(1);
    } finally {
      await db.drop();
    }
  });

  it('REQ-769: replace refuses while a job of the org is leased', async () => {
    const db = await createTestDatabase();
    try {
      const seeded = await seedTwoTenants(db.pool, { a: 'fresh' });
      const saved = await bundleOf(db, seeded.a.orgId);
      await db.pool.query(
        `INSERT INTO org_suspensions (org_id, reason, suspended_by)
                           VALUES ($1, 'restore', 'test')`,
        [seeded.a.orgId],
      );
      await db.pool.query(
        `INSERT INTO jobs (run_id, workspace_id, state, lease_owner, lease_expires_at)
         VALUES ($1, $2, 'leased', 'w1', now() + interval '1 minute')
         ON CONFLICT (run_id) DO UPDATE SET state = 'leased', lease_owner = 'w1',
           lease_expires_at = now() + interval '1 minute'`,
        [seeded.a.runId, seeded.a.workspaceId],
      );
      await expect(load(db, saved, 'replace')).rejects.toThrow(/still leased/);
    } finally {
      await db.drop();
    }
  });
});

/** Edits one table's rows of a bundle and re-signs it, keeping the header's counts right. */
function withRows(
  all: readonly string[],
  table: string,
  edit: (rows: Record<string, unknown>[]) => Record<string, unknown>[],
): string[] {
  const header = Header.parse(JSON.parse(all[0] ?? '{}'));
  const body = all.slice(1, -1);
  const mine = (l: string) => l.startsWith(`{"t":"${table}",`);
  const first = body.findIndex(mine);
  const rows = edit(body.filter(mine).map((l) => RowLine.parse(JSON.parse(l)).r));
  const others = body.filter((l) => !mine(l));
  const at = first < 0 ? others.length : first;
  const tables = header.tables.some((t) => t.name === table)
    ? header.tables.map((t) => (t.name === table ? { ...t, rows: rows.length } : t))
    : [...header.tables, { name: table, rows: rows.length }];
  return resign([
    JSON.stringify({ ...header, tables }),
    ...others.slice(0, at),
    ...rows.map((r) => JSON.stringify({ t: table, r })),
    ...others.slice(at),
    all.at(-1) ?? '',
  ]);
}

describe('org import refuses a bundle that reaches outside its org (REQ-769)', () => {
  it('REQ-769: a table an export never writes, or a blank line, is refused', async () => {
    const other = await createTestDatabase();
    try {
      await expect(
        load(
          other,
          withRows(lines, 'org_billing', () => []),
        ),
      ).rejects.toThrow(/doesn't import/);
      const blank = [...lines.slice(0, 2), '', ...lines.slice(2)];
      await expect(load(other, blank)).rejects.toThrow(/blank line/);
      expect(
        await count(other, 'SELECT count(*) FROM organizations WHERE id = $1', [tenants.a.orgId]),
      ).toBe(0);
    } finally {
      await other.drop();
    }
  });

  it("REQ-769: a row placed in another org's workspace or pointing at its rows is refused", async () => {
    const db = await createTestDatabase();
    try {
      const seeded = await seedTwoTenants(db.pool, { a: 'fresh' });
      const saved = await bundleOf(db, seeded.a.orgId);
      await db.pool.query(
        `INSERT INTO org_suspensions (org_id, reason, suspended_by) VALUES ($1, 'restore', 'test')`,
        [seeded.a.orgId],
      );
      const otherB = await contentOf(db, seeded.b.orgId);
      const moved = withRows(saved, 'workflows', (rows) =>
        rows.map((r) => ({
          ...r,
          workspace_id: seeded.b.workspaceId,
          ...('org_id' in r ? { org_id: seeded.b.orgId } : {}),
        })),
      );
      await expect(load(db, moved, 'replace')).rejects.toThrow(/another org|not this org's/);
      const pointed = withRows(saved, 'runs', (rows) =>
        rows.map((r) => ({ ...r, workflow_id: seeded.b.workflowId })),
      );
      await expect(load(db, pointed, 'replace')).rejects.toThrow(/points at a workflows row/);
      const slugB = (
        await db.pool.query<{ slug: string }>('SELECT slug FROM organizations WHERE id = $1', [
          seeded.b.orgId,
        ])
      ).rows[0]?.slug;
      const redirect = withRows(saved, 'slug_redirects', (rows) => [
        ...rows,
        {
          org_id: seeded.a.orgId,
          kind: 'org',
          old_slug: slugB,
          target_workspace: null,
          expires_at: '2999-01-01T00:00:00+00:00',
        },
      ]);
      await expect(load(db, redirect, 'replace')).rejects.toThrow(/another org's address/);
      const renamed = withRows(saved, 'users', (rows) =>
        rows.map((r) => ({ ...r, email: `someone-else-${String(r.id)}@example.test` })),
      );
      await expect(load(db, renamed, 'replace')).rejects.toThrow(/another email/);
      expect(await contentOf(db, seeded.b.orgId)).toEqual(otherB);
      expect(
        await count(db, 'SELECT count(*) FROM runs WHERE workspace_id = $1', [
          seeded.a.workspaceId,
        ]),
      ).toBeGreaterThan(0);
    } finally {
      await db.drop();
    }
  });

  it("REQ-769: a row keyed to another org beside this org's workspace is refused", async () => {
    const db = await createTestDatabase();
    try {
      const seeded = await seedTwoTenants(db.pool, { a: 'fresh' });
      await db.pool.query(
        `INSERT INTO jobs (run_id, workspace_id, state) VALUES ($1, $2, 'ready')
         ON CONFLICT (run_id) DO NOTHING`,
        [seeded.a.runId, seeded.a.workspaceId],
      );
      const saved = await bundleOf(db, seeded.a.orgId);
      await db.pool.query(
        `INSERT INTO org_suspensions (org_id, reason, suspended_by) VALUES ($1, 'restore', 'test')`,
        [seeded.a.orgId],
      );
      const otherB = await contentOf(db, seeded.b.orgId);
      const rekeyed = withRows(saved, 'jobs', (rows) =>
        rows.map((r) => ({ ...r, org_id: seeded.b.orgId, workspace_id: seeded.a.workspaceId })),
      );
      expect(rekeyed.some((l) => l.startsWith('{"t":"jobs",'))).toBe(true);
      await expect(load(db, rekeyed, 'replace')).rejects.toThrow(/another org/);
      const unkeyed = withRows(saved, 'jobs', (rows) =>
        rows.map((r) => ({ ...r, org_id: null, workspace_id: null })),
      );
      await expect(load(db, unkeyed, 'replace')).rejects.toThrow(/another org/);
      // A table keyed only by workspace needs its workspace.
      const homeless = withRows(saved, 'run_events', (rows) =>
        rows.map((r) => ({ ...r, workspace_id: null })),
      );
      expect(homeless.some((l) => l.startsWith('{"t":"run_events",'))).toBe(true);
      await expect(load(db, homeless, 'replace')).rejects.toThrow(/another org/);
      expect(await contentOf(db, seeded.b.orgId)).toEqual(otherB);
    } finally {
      await db.drop();
    }
  });

  it("REQ-769: an org redirect holding another org's live redirect is refused", async () => {
    const db = await createTestDatabase();
    try {
      const seeded = await seedTwoTenants(db.pool, { a: 'fresh' });
      const saved = await bundleOf(db, seeded.a.orgId);
      await db.pool.query(
        `INSERT INTO org_suspensions (org_id, reason, suspended_by) VALUES ($1, 'restore', 'test')`,
        [seeded.a.orgId],
      );
      await db.pool.query(
        `INSERT INTO slug_redirects (org_id, kind, old_slug, expires_at)
         VALUES ($1, 'org', 'b-old-name', now() + interval '30 days')`,
        [seeded.b.orgId],
      );
      const redirect = withRows(saved, 'slug_redirects', (rows) => [
        ...rows,
        {
          org_id: seeded.a.orgId,
          kind: 'org',
          old_slug: 'b-old-name',
          target_workspace: null,
          expires_at: '2999-01-01T00:00:00+00:00',
        },
      ]);
      await expect(load(db, redirect, 'replace')).rejects.toThrow(/another org's address/);
    } finally {
      await db.drop();
    }
  });

  it('REQ-769: a step mid-dispatch that claims evidence is refused', async () => {
    const other = await createTestDatabase();
    try {
      const faked = withRows(lines, 'steps', (rows) =>
        rows.map((r, i) =>
          i === 0
            ? {
                ...r,
                status: 'dispatching',
                idempotency_key: `${String(r.run_id)}:${String(r.step_seq)}`,
                dispatch_state: 'no_effect',
              }
            : r,
        ),
      );
      await expect(load(other, faked)).rejects.toThrow(/dispatching step/);
    } finally {
      await other.drop();
    }
  });

  it('REQ-769: replace never lowers a fencing token this install already handed out', async () => {
    const db = await createTestDatabase();
    try {
      const seeded = await seedTwoTenants(db.pool, { a: 'fresh' });
      await db.pool.query(
        `INSERT INTO jobs (run_id, workspace_id, state, lease_version) VALUES ($1, $2, 'ready', 50)
         ON CONFLICT (run_id) DO UPDATE SET state = 'ready', lease_version = 50`,
        [seeded.a.runId, seeded.a.workspaceId],
      );
      const saved = await bundleOf(db, seeded.a.orgId);
      // Claims after the export moved the token on.
      await db.pool.query('UPDATE jobs SET lease_version = 70 WHERE run_id = $1', [seeded.a.runId]);
      await db.pool.query(
        `INSERT INTO org_suspensions (org_id, reason, suspended_by) VALUES ($1, 'restore', 'test')`,
        [seeded.a.orgId],
      );
      await load(db, saved, 'replace');
      const job = await db.pool.query<{ version: string; state: string }>(
        'SELECT lease_version::text AS version, state FROM jobs WHERE run_id = $1',
        [seeded.a.runId],
      );
      expect(job.rows).toEqual([{ version: '71', state: 'ready' }]);
    } finally {
      await db.drop();
    }
  });
});

describe('org import checks the stream itself (REQ-769)', () => {
  it('REQ-769: a row count off, split rows or ids out of order are refused', async () => {
    const other = await createTestDatabase();
    try {
      const header = Header.parse(JSON.parse(lines[0] ?? '{}'));
      const off = resign([
        JSON.stringify({
          ...header,
          tables: header.tables.map((t) => (t.name === 'runs' ? { ...t, rows: t.rows + 1 } : t)),
        }),
        ...lines.slice(1),
      ]);
      await expect(load(other, off)).rejects.toThrow(/row count off for runs/);
      const firstOrg = lines.findIndex((l) => l.startsWith('{"t":"organizations",'));
      const split = resign([...lines.slice(0, -1), lines[firstOrg] ?? '', lines.at(-1) ?? '']);
      await expect(load(other, split)).rejects.toThrow(/not together/);
      // A run's events are read by id: a later event must keep a higher id.
      for (const seq of [2, 3]) {
        await source.pool.query(
          `INSERT INTO run_events (workspace_id, run_id, workflow_id, seq, to_status)
           VALUES ($1, $2, $3, $4, 'running')`,
          [tenants.a.workspaceId, tenants.a.runId, tenants.a.workflowId, seq],
        );
      }
      const more = await bundleOf(source, tenants.a.orgId);
      await source.pool.query('DELETE FROM run_events WHERE run_id = $1 AND seq IN (2, 3)', [
        tenants.a.runId,
      ]);
      const reversed = withRows(more, 'run_events', (rows) => [...rows].reverse());
      await expect(load(other, reversed)).rejects.toThrow(/run_events are not in id order/);
      const holed = withRows(more, 'run_events', (rows) =>
        rows.map((r, i) => (i === 1 ? { ...r, id: null } : r)),
      );
      await expect(load(other, holed)).rejects.toThrow(/run_events are not in id order/);
      expect(
        await count(other, 'SELECT count(*) FROM organizations WHERE id = $1', [tenants.a.orgId]),
      ).toBe(0);
    } finally {
      await other.drop();
    }
  });

  it('REQ-769: a user already here with the same email is kept as it is', async () => {
    const db = await createTestDatabase();
    try {
      const first = lines.find((l) => l.startsWith('{"t":"users",')) ?? '';
      const user = z
        .object({ id: z.string(), email: z.string() })
        .parse(RowLine.parse(JSON.parse(first)).r);
      await db.pool.query(
        `INSERT INTO users (id, email, display_name) VALUES ($1, $2, 'Here already')`,
        [user.id, user.email],
      );
      await db.pool.query(
        `INSERT INTO user_credentials (user_id, password_hash, totp_secret)
         VALUES ($1, '$argon2id$kept', decode(repeat('ab', 20), 'hex'))`,
        [user.id],
      );
      const result = await load(db, lines);
      expect(result.usersReused).toBe(1);
      const kept = await db.pool.query<{ name: string; hash: string }>(
        `SELECT u.display_name AS name, c.password_hash AS hash
           FROM users u JOIN user_credentials c ON c.user_id = u.id WHERE u.id = $1`,
        [user.id],
      );
      expect(kept.rows).toEqual([{ name: 'Here already', hash: '$argon2id$kept' }]);
      // Users new to this install come with no way to sign in.
      expect(
        await count(
          db,
          `SELECT count(*) FROM user_credentials c
            JOIN org_memberships m ON m.user_id = c.user_id AND m.org_id = $1
           WHERE c.user_id <> $2`,
          [tenants.a.orgId, user.id],
        ),
      ).toBe(0);
    } finally {
      await db.drop();
    }
  });
});

/** A copy of the bundle's first project, under a new id and parent, never the default. */
function projectLike(
  rows: readonly Record<string, unknown>[],
  id: string,
  parentId: string | null,
): Record<string, unknown> {
  return { ...rows[0], id, name: id, parent_id: parentId, is_default: false };
}

describe('org import checks what the triggers would have (REQ-769)', () => {
  it('REQ-769: a project tree that loops is refused', async () => {
    const other = await createTestDatabase();
    try {
      const looped = withRows(lines, 'projects', (rows) => [
        ...rows,
        projectLike(rows, 'prj_loop_a', 'prj_loop_b'),
        projectLike(rows, 'prj_loop_b', 'prj_loop_a'),
      ]);
      await expect(load(other, looped)).rejects.toThrow(/loop or nest/);
      expect(
        await count(other, 'SELECT count(*) FROM organizations WHERE id = $1', [tenants.a.orgId]),
      ).toBe(0);
    } finally {
      await other.drop();
    }
  });

  it('REQ-769: projects nested six deep are refused', async () => {
    const other = await createTestDatabase();
    try {
      const deep = withRows(lines, 'projects', (rows) => [
        ...rows,
        ...Array.from({ length: 6 }, (_, i) =>
          projectLike(rows, `prj_deep_${String(i + 1)}`, i === 0 ? null : `prj_deep_${String(i)}`),
        ),
      ]);
      await expect(load(other, deep)).rejects.toThrow(/loop or nest/);
      expect(
        await count(other, 'SELECT count(*) FROM organizations WHERE id = $1', [tenants.a.orgId]),
      ).toBe(0);
    } finally {
      await other.drop();
    }
  });

  it("REQ-769: each org_imported row names the source's last seal for its workspace", async () => {
    const db = await createTestDatabase();
    const other = await createTestDatabase();
    try {
      const seeded = await seedTwoTenants(db.pool, { a: 'fresh' });
      await db.pool.query(
        `INSERT INTO audit_seals (workspace_id, seq, tx_from, tx_to, event_count, first_id, last_id,
                                  prev_hash, hash)
         VALUES ($1, 1, '1', '2', 1, 1, 1, NULL, decode(repeat('ab', 32), 'hex')),
                ($1, 2, '2', '3', 1, 2, 2, decode(repeat('ab', 32), 'hex'),
                 decode(repeat('cd', 32), 'hex'))`,
        [seeded.a.workspaceId],
      );
      const saved = await bundleOf(db, seeded.a.orgId);
      const header = z
        .looseObject({
          audit_heads: z.array(
            z.object({ workspace_id: z.string(), seq: z.number(), hash: z.string() }),
          ),
        })
        .parse(JSON.parse(saved[0] ?? '{}'));
      const head = header.audit_heads.find((h) => h.workspace_id === seeded.a.workspaceId);
      expect(head).toEqual({
        workspace_id: seeded.a.workspaceId,
        seq: 2,
        hash: 'cd'.repeat(32),
      });
      await load(other, saved);
      const imported = await other.pool.query<{ summary: Record<string, unknown> }>(
        `SELECT summary FROM audit_events
          WHERE action = 'org_imported' AND target_id = $1 AND workspace_id = $2`,
        [seeded.a.orgId, seeded.a.workspaceId],
      );
      expect(imported.rows).toHaveLength(1);
      expect(imported.rows[0]?.summary.source_seal).toEqual({ seq: 2, hash: 'cd'.repeat(32) });
    } finally {
      await other.drop();
      await db.drop();
    }
  });
});

describe('org restore clears what it removed (REQ-769)', () => {
  it("REQ-769: replace clears a member's last workspace it removed and no one else's", async () => {
    const db = await createTestDatabase();
    try {
      const seeded = await seedTwoTenants(db.pool, { a: 'fresh' });
      const saved = await bundleOf(db, seeded.a.orgId);
      // A workspace made after the export, with nothing in it yet.
      await db.pool.query(
        `INSERT INTO workspaces (id, org_id, name, slug) VALUES ('ws_after_export', $1, 'Later', 'later')`,
        [seeded.a.orgId],
      );
      await db.pool.query(`UPDATE users SET last_workspace_id = 'ws_after_export' WHERE id = $1`, [
        seeded.a.userId,
      ]);
      await db.pool.query('UPDATE users SET last_workspace_id = $1 WHERE id = $2', [
        seeded.b.workspaceId,
        seeded.b.userId,
      ]);
      await db.pool.query(
        `INSERT INTO org_suspensions (org_id, reason, suspended_by) VALUES ($1, 'restore', 'test')`,
        [seeded.a.orgId],
      );
      await load(db, saved, 'replace');
      const last = await db.pool.query<{ id: string; ws: string | null }>(
        'SELECT id, last_workspace_id AS ws FROM users WHERE id = ANY($1::text[]) ORDER BY id',
        [[seeded.a.userId, seeded.b.userId]],
      );
      expect(Object.fromEntries(last.rows.map((r) => [r.id, r.ws]))).toEqual({
        [seeded.a.userId]: null,
        [seeded.b.userId]: seeded.b.workspaceId,
      });
      expect(await count(db, `SELECT count(*) FROM workspaces WHERE id = 'ws_after_export'`)).toBe(
        0,
      );
    } finally {
      await db.drop();
    }
  });
});
