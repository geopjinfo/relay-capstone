import { readdir } from 'node:fs/promises';
import { sql, type Kysely } from 'kysely';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  createAuditReadRepository,
  createDb,
  migrate,
  ORG_POLICY_EXPR,
  sealAuditEvents,
  type Database,
  type OrgAuditFilter,
} from '@relay/db';
import { createTestDatabase, type TestDatabase } from '../../../../../test/harness/test-db.js';

// REQ-767, migration 0161: audit events carry their org, and an org's audit reads across its
// workspaces and no further.

let db: TestDatabase;
let kdb: Kysely<Database>;

async function insertEvent(workspaceId: string, action: string, orgId?: string): Promise<void> {
  await db.pool.query(
    `INSERT INTO audit_events (workspace_id, actor_type, channel, area, action, outcome${orgId === undefined ? '' : ', org_id'})
     VALUES ($1, 'system', 'system', 'platform', $2, 'success'${orgId === undefined ? '' : ', $3'})`,
    orgId === undefined ? [workspaceId, action] : [workspaceId, action, orgId],
  );
}

/** Runs `fn` as the api role, held to `workspaceId` the way a request is. */
async function asApi<T>(
  workspaceId: string,
  fn: (trx: Kysely<Database>) => Promise<T>,
): Promise<T> {
  return kdb.transaction().execute(async (trx) => {
    await sql`SET LOCAL ROLE relay_api`.execute(trx);
    await sql`SELECT set_config('relay.workspace_id', ${workspaceId}, true)`.execute(trx);
    return fn(trx);
  });
}

/** Snapshot xmin is cluster-wide, so another file's open transaction can hold a batch back. */
async function sealAll(): Promise<void> {
  for (let i = 0; i < 200; i += 1) {
    await sealAuditEvents(kdb);
    const left = await db.pool.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM audit_events
       WHERE tx_id >= (SELECT coalesce(max(tx_to), '0'::xid8) FROM audit_seals)`,
    );
    if (left.rows[0]?.n === 0) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error('audit events stayed unsealed');
}

const orgPage = (workspaceId: string, filter: OrgAuditFilter = {}, limit = 50) =>
  asApi(workspaceId, (trx) =>
    createAuditReadRepository(trx, { workspaceId }).orgPage(filter, limit),
  );

beforeAll(async () => {
  db = await createTestDatabase();
  kdb = createDb(db.pool);
  await db.pool.query(`INSERT INTO organizations (id, name) VALUES ('org_a', 'A'), ('org_b', 'B')`);
  await db.pool.query(
    `INSERT INTO workspaces (id, org_id, name) VALUES
       ('ws_a1', 'org_a', 'A one'), ('ws_a2', 'org_a', 'A two'), ('ws_b1', 'org_b', 'B one')`,
  );
});
afterAll(async () => {
  await db.drop();
});

describe('org audit (migration 0161)', () => {
  it("REQ-767: an event is filed under its workspace's org, whatever the writer sent", async () => {
    await insertEvent('ws_a1', 'stamped');
    await insertEvent('ws_b1', 'forged', 'org_a');
    const res = await db.pool.query<{ action: string; org_id: string }>(
      `SELECT action, org_id FROM audit_events WHERE action IN ('stamped', 'forged') ORDER BY action`,
    );
    expect(res.rows).toEqual([
      { action: 'forged', org_id: 'org_b' },
      { action: 'stamped', org_id: 'org_a' },
    ]);
  });

  it("REQ-767: an org's audit reads every workspace of the org, newest first, and nothing of another org", async () => {
    await insertEvent('ws_a1', 'a_one');
    await insertEvent('ws_a2', 'a_two');
    await insertEvent('ws_b1', 'b_one');
    const page = await orgPage('ws_a1');
    const seen = page.events.map((e) => [e.workspaceId, e.action]);
    expect(seen.slice(0, 2)).toEqual([
      ['ws_a2', 'a_two'],
      ['ws_a1', 'a_one'],
    ]);
    expect(page.events.every((e) => e.workspaceId === 'ws_a1' || e.workspaceId === 'ws_a2')).toBe(
      true,
    );
    // The same call from B's workspace reads B's org only.
    const b = await orgPage('ws_b1');
    expect(b.events.map((e) => e.workspaceId)).not.toContain('ws_a1');
    expect(b.events.map((e) => e.action)).toContain('b_one');
  });

  it('REQ-767: filters, the workspace filter included, narrow before the limit, and the cursor pages', async () => {
    for (let i = 0; i < 3; i += 1) await insertEvent('ws_a2', 'paged');
    // Newer than the matches, so filtering after the limit would leave a short first page.
    for (let i = 0; i < 3; i += 1) await insertEvent('ws_a2', 'not_paged');
    const first = await orgPage('ws_a1', { action: 'paged', workspaceId: 'ws_a2' }, 2);
    expect(first.events).toHaveLength(2);
    expect(first.next).not.toBeNull();
    const rest = await asApi('ws_a1', (trx) =>
      createAuditReadRepository(trx, { workspaceId: 'ws_a1' }).orgPage(
        { action: 'paged' },
        2,
        first.next ?? undefined,
      ),
    );
    expect(rest.events.map((e) => e.action)).toEqual(['paged']);
    expect(rest.next).toBeNull();
    const other = await orgPage('ws_a1', { workspaceId: 'ws_b1' });
    expect(other.events).toEqual([]);
  });

  it("REQ-767: sealed is each event's own workspace chain, though the api may read only its own seals", async () => {
    await insertEvent('ws_a2', 'to_seal');
    await sealAll();
    const page = await orgPage('ws_a1', { action: 'to_seal' });
    expect(page.events.map((e) => [e.workspaceId, e.sealed])).toEqual([['ws_a2', true]]);
    await insertEvent('ws_a2', 'not_sealed');
    const later = await orgPage('ws_a1', { action: 'not_sealed' });
    expect(later.events.map((e) => [e.workspaceId, e.sealed])).toEqual([['ws_a2', false]]);
  });

  it('REQ-767: the export refuses past its cap, and the plain workspace read stays on its workspace', async () => {
    const all = await asApi('ws_a1', (trx) =>
      createAuditReadRepository(trx, { workspaceId: 'ws_a1' }).orgExport({}, 1),
    );
    expect(all).toBe('too_many');
    const own = await asApi('ws_a1', (trx) =>
      createAuditReadRepository(trx, { workspaceId: 'ws_a1' }).page({}, 50),
    );
    expect(own.events.some((e) => e.action === 'a_two')).toBe(false);
  });

  it('REQ-767: the api cannot read another org through the table, and the function refuses bad input', async () => {
    const direct = await asApi(
      'ws_a1',
      async (trx) =>
        (
          await sql<{
            n: string;
          }>`SELECT count(*)::text AS n FROM audit_events WHERE org_id = 'org_b'`.execute(trx)
        ).rows[0]?.n,
    );
    expect(direct).toBe('0');
    await expect(
      asApi('ws_a1', (trx) =>
        sql`SELECT * FROM relay_org_audit_page('{"org_id": "org_b"}'::jsonb, NULL, NULL, 10)`.execute(
          trx,
        ),
      ),
    ).rejects.toMatchObject({ code: '22023' });
    await expect(
      kdb.transaction().execute(async (trx) => {
        await sql`SET LOCAL ROLE relay_api`.execute(trx);
        return sql`SELECT * FROM relay_org_audit_page('{}'::jsonb, NULL, NULL, 10)`.execute(trx);
      }),
    ).rejects.toMatchObject({ code: '42501' });
    for (const [args, why] of [
      ["'{}'::jsonb, now(), NULL, 10", 'half cursor'],
      ["'{}'::jsonb, NULL, NULL, 0", 'limit 0'],
      ["'{}'::jsonb, NULL, NULL, 50002", 'limit over the cap'],
      ["'[]'::jsonb, NULL, NULL, 10", 'not an object'],
      [`'{"area": 1}'::jsonb, NULL, NULL, 10`, 'not a string'],
    ] as const) {
      await expect(
        asApi('ws_a1', (trx) =>
          sql`SELECT * FROM relay_org_audit_page(${sql.raw(args)})`.execute(trx),
        ),
        why,
      ).rejects.toMatchObject({ code: '22023' });
    }
    // Only the api may call it: the worker is refused before the body runs, workspace or not.
    await expect(
      kdb.transaction().execute(async (trx) => {
        await sql`SET LOCAL ROLE relay_worker`.execute(trx);
        await sql`SELECT set_config('relay.workspace_id', 'ws_a1', true)`.execute(trx);
        return sql`SELECT * FROM relay_org_audit_page('{}'::jsonb, NULL, NULL, 10)`.execute(trx);
      }),
    ).rejects.toThrow(/permission denied for function relay_org_audit_page/);
    const can = await db.pool.query<{ role: string; ok: boolean }>(
      `SELECT r AS role, has_function_privilege(r, 'relay_org_audit_page(jsonb, timestamptz, bigint, integer)', 'EXECUTE') AS ok
         FROM unnest(ARRAY['public', 'relay_worker', 'relay_api']) r ORDER BY r`,
    );
    expect(can.rows).toEqual([
      { role: 'public', ok: false },
      { role: 'relay_api', ok: true },
      { role: 'relay_worker', ok: false },
    ]);
  });

  it('REQ-767: a time without an offset reads as UTC whatever the session TimeZone', async () => {
    await insertEvent('ws_a1', 'tz_probe');
    const at = await db.pool.query<{ t: string }>(
      `SELECT to_char(occurred_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US') AS t
         FROM audit_events WHERE action = 'tz_probe'`,
    );
    const naive = at.rows[0]?.t ?? '';
    const found = await asApi('ws_a1', async (trx) => {
      await sql`SET LOCAL TimeZone = 'America/Los_Angeles'`.execute(trx);
      return createAuditReadRepository(trx, { workspaceId: 'ws_a1' }).orgPage(
        { action: 'tz_probe', from: naive },
        5,
      );
    });
    expect(found.events.map((e) => e.action)).toEqual(['tz_probe']);
  });

  it("REQ-767: the api's org policy on audit events is the REQ-703 org rule", async () => {
    const res = await db.pool.query<{ qual: string; check: string; permissive: string }>(
      `SELECT qual, with_check AS check, permissive FROM pg_policies
        WHERE tablename = 'audit_events' AND policyname = 'audit_events_api_org'
          AND roles = '{relay_api}' AND cmd = 'ALL'`,
    );
    expect(res.rows).toEqual([
      { qual: ORG_POLICY_EXPR, check: ORG_POLICY_EXPR, permissive: 'RESTRICTIVE' },
    ]);
  });
});

it('REQ-767: events written before the column get their org on upgrade, and their seals still verify', async () => {
  const old = await createTestDatabase({ empty: true });
  try {
    const files = (await readdir(new URL('../../../migrations/', import.meta.url))).sort();
    await migrate({
      databaseUrl: old.url,
      count: files.findIndex((f) => f.endsWith('_audit_org_id.sql')),
    });
    await old.pool.query(`INSERT INTO organizations (id, name) VALUES ('org_up', 'Up')`);
    await old.pool.query(
      `INSERT INTO workspaces (id, org_id, name) VALUES ('ws_up', 'org_up', 'Up')`,
    );
    for (const ws of ['ws_default', 'ws_up', 'ws_up']) {
      await old.pool.query(
        `INSERT INTO audit_events (workspace_id, actor_type, channel, area, action, outcome)
         VALUES ($1, 'system', 'system', 'platform', 'before_upgrade', 'success')`,
        [ws],
      );
    }
    const odb = createDb(old.pool);
    for (let i = 0; i < 200; i += 1) {
      await sealAuditEvents(odb);
      const left = await old.pool.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM audit_events
          WHERE tx_id >= (SELECT coalesce(max(tx_to), '0'::xid8) FROM audit_seals)`,
      );
      if (left.rows[0]?.n === 0) break;
      await new Promise((r) => setTimeout(r, 25));
    }
    // Between expand and contract the api still sees the unfilled rows, and they still verify.
    await migrate({ databaseUrl: old.url, count: 1 });
    const applied = await old.pool.query<{ name: string }>(
      'SELECT name FROM pgmigrations ORDER BY id DESC LIMIT 1',
    );
    expect(applied.rows[0]?.name).toMatch(/_audit_org_id$/);
    const apiView = await odb.transaction().execute(async (trx) => {
      await sql`SET LOCAL ROLE relay_api`.execute(trx);
      await sql`SELECT set_config('relay.workspace_id', 'ws_up', true)`.execute(trx);
      const repo = createAuditReadRepository(trx, { workspaceId: 'ws_up' });
      return { page: await repo.page({}, 10), report: await repo.verify({}, 1000) };
    });
    expect(apiView.page.events.map((e) => e.action)).toEqual(['before_upgrade', 'before_upgrade']);
    expect(apiView.report).toMatchObject({ status: 'verified' });
    await migrate({ databaseUrl: old.url });
    const rows = await old.pool.query<{ workspace_id: string; org_id: string; n: number }>(
      `SELECT workspace_id, org_id, count(*)::int AS n FROM audit_events
        GROUP BY 1, 2 ORDER BY 1`,
    );
    expect(rows.rows).toEqual([
      { workspace_id: 'ws_default', org_id: 'org_default', n: 1 },
      { workspace_id: 'ws_up', org_id: 'org_up', n: 2 },
    ]);
    for (const ws of ['ws_default', 'ws_up']) {
      const report = await createAuditReadRepository(odb, { workspaceId: ws }).verify({}, 1000);
      expect(report, ws).toMatchObject({ status: 'verified', eventsUnsealed: 0 });
    }
  } finally {
    await old.drop();
  }
});
