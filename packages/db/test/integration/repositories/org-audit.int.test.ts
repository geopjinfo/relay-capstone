import { sql, type Kysely } from 'kysely';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  createAuditReadRepository,
  createDb,
  sealAuditEvents,
  type Database,
  type OrgAuditFilter,
} from '@relay/db';
import { createTestDatabase, type TestDatabase } from '../../../../../test/harness/test-db.js';

// REQ-767, migration 0148: audit events carry their org, and an org's audit reads across its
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

describe('org audit (migration 0148)', () => {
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
    // Only the api may call it.
    await expect(
      kdb.transaction().execute(async (trx) => {
        await sql`SET LOCAL ROLE relay_worker`.execute(trx);
        return sql`SELECT * FROM relay_org_audit_page('{}'::jsonb, NULL, NULL, 10)`.execute(trx);
      }),
    ).rejects.toMatchObject({ code: '42501' });
  });
});
