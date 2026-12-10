import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { insertWorkflow } from '../../../../../test/harness/builders.js';
import { createTestDatabase, type TestDatabase } from '../../../../../test/harness/test-db.js';

let db: TestDatabase;
let wfB: string;

beforeAll(async () => {
  db = await createTestDatabase();
  await db.pool.query(`INSERT INTO organizations (id, name) VALUES ('org_lk', 'B')`);
  await db.pool.query(`INSERT INTO workspaces (id, org_id, name) VALUES ('ws_lk', 'org_lk', 'B')`);
  wfB = await insertWorkflow(db.pool, { workspaceId: 'ws_lk', status: 'published' });
});
afterAll(async () => {
  await db.drop();
});

/** Runs `fn` as relay_api in a transaction acting in `ws`, always rolled back. */
async function asApi<T>(ws: string | null, fn: (c: pg.PoolClient) => Promise<T>): Promise<T> {
  const client = await db.pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('SET LOCAL ROLE relay_api');
    if (ws !== null) await client.query(`SELECT set_config('relay.workspace_id', $1, true)`, [ws]);
    return await fn(client);
  } finally {
    await client.query('ROLLBACK');
    client.release();
  }
}

describe('tenant lookups (0135)', () => {
  it("REQ-713: the api role learns a workflow's workspace from its id and nothing else", async () => {
    const found = await asApi('ws_default', async (c) => {
      const ws = await c.query<{ ws: string | null }>('SELECT relay_workflow_workspace($1) AS ws', [
        wfB,
      ]);
      // Acting in another workspace, the row itself stays hidden.
      const rows = await c.query('SELECT id FROM workflows WHERE id = $1', [wfB]);
      return { ws: ws.rows[0]?.ws, visible: rows.rowCount };
    });
    expect(found).toEqual({ ws: 'ws_lk', visible: 0 });
    const missing = await asApi(null, (c) =>
      c.query<{ ws: string | null }>('SELECT relay_workflow_workspace($1) AS ws', ['wf_none']),
    );
    expect(missing.rows[0]?.ws).toBeNull();
  });

  it("REQ-713: a write that doesn't name its workspace takes the transaction's, else ws_default", async () => {
    const client = await db.pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(`SELECT set_config('relay.workspace_id', 'ws_lk', true)`);
      const inB = await client.query<{ workspace_id: string }>(
        `INSERT INTO runs (id, workflow_id, definition_snapshot, status, trigger_type, input, trace_id)
         SELECT 'run_lk_b', w.id, w.definition, 'queued', 'manual', '{}', 'tr_lk_b'
           FROM workflows w WHERE w.id = $1 RETURNING workspace_id`,
        [wfB],
      );
      await client.query('ROLLBACK');
      expect(inB.rows[0]?.workspace_id).toBe('ws_lk');
      const plain = await db.pool.query<{ d: string }>(
        `SELECT COALESCE(NULLIF(current_setting('relay.workspace_id', true), ''), 'ws_default') AS d`,
      );
      expect(plain.rows[0]?.d).toBe('ws_default');
      const defaults = await db.pool.query<{ table_name: string; column_default: string }>(
        `SELECT table_name, column_default FROM information_schema.columns
          WHERE table_schema = current_schema() AND column_name = 'workspace_id'
            AND table_name IN ('workflows', 'runs', 'steps', 'approvals', 'jobs') ORDER BY 1`,
      );
      for (const row of defaults.rows)
        expect(row.column_default, row.table_name).toContain('relay.workspace_id');
    } finally {
      client.release();
    }
  });

  it('REQ-715: the api role lists every workspace id through relay_workspace_ids and reads nothing else', async () => {
    const ids = await asApi('ws_default', async (c) => {
      const listed = await c.query<{ id: string }>('SELECT relay_workspace_ids() AS id');
      const visible = await c.query('SELECT id FROM workspaces');
      return { listed: listed.rows.map((r) => r.id), visible: visible.rowCount };
    });
    expect(ids.listed).toEqual(expect.arrayContaining(['ws_default', 'ws_lk']));
    expect([...ids.listed].sort()).toEqual(ids.listed);
    expect(ids.visible).toBe(1);
  });

  it('REQ-730: an archived workspace drops out of key and webhook lookups and the active list, and comes back on restore', async () => {
    await db.pool.query(
      `INSERT INTO api_keys (id, workspace_id, name, prefix, secret_sha256, scopes)
       VALUES ('key_lk_arch', 'ws_lk', 'k', 'rly_test_lkarch01', decode(repeat('01', 32), 'hex'), '{workflows:read}')`,
    );
    const read = () =>
      asApi(null, async (c) => {
        const key = await c.query(
          `SELECT id FROM relay_api_key_lookup(decode(repeat('01', 32), 'hex'))`,
        );
        const ws = await c.query<{ ws: string | null }>(
          'SELECT relay_workflow_workspace($1) AS ws',
          [wfB],
        );
        const active = await c.query<{ id: string }>('SELECT relay_active_workspace_ids() AS id');
        const all = await c.query<{ id: string }>('SELECT relay_workspace_ids() AS id');
        return {
          key: key.rowCount,
          ws: ws.rows[0]?.ws ?? null,
          active: active.rows.some((r) => r.id === 'ws_lk'),
          all: all.rows.some((r) => r.id === 'ws_lk'),
        };
      });
    expect(await read()).toEqual({ key: 1, ws: 'ws_lk', active: true, all: true });
    await db.pool.query(`UPDATE workspaces SET archived_at = now() WHERE id = 'ws_lk'`);
    expect(await read()).toEqual({ key: 0, ws: null, active: false, all: true });
    await db.pool.query(`UPDATE workspaces SET archived_at = NULL WHERE id = 'ws_lk'`);
    expect(await read()).toEqual({ key: 1, ws: 'ws_lk', active: true, all: true });
  });
});
