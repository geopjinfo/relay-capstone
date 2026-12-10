import { randomBytes, randomUUID } from 'node:crypto';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { insertWorkflow } from '../../../../../test/harness/builders.js';
import { createTestDatabase, type TestDatabase } from '../../../../../test/harness/test-db.js';

// REQ-714 part three (D-2019): the worker role sees and writes only the workspace its transaction
// names in relay.workspace_id, or every workspace under '*', and nothing with the setting unset.
const PASSWORD = randomBytes(12).toString('hex');
const LOGIN = `relay_worker_wp_${randomBytes(4).toString('hex')}`;
let db: TestDatabase;
let worker: pg.Pool;
const runs: Record<string, string> = {};

beforeAll(async () => {
  db = await createTestDatabase();
  await db.pool.query(`CREATE ROLE ${LOGIN} LOGIN PASSWORD '${PASSWORD}' IN ROLE relay_worker`);
  await db.pool.query(`
    INSERT INTO organizations (id, name) VALUES ('org_wp', 'B');
    INSERT INTO workspaces (id, org_id, name) VALUES ('ws_wp', 'org_wp', 'B');
  `);
  for (const ws of ['ws_default', 'ws_wp']) {
    const wf = await insertWorkflow(db.pool, { workspaceId: ws });
    const id = `run_${randomUUID()}`;
    await db.pool.query(
      `INSERT INTO runs (id, workflow_id, definition_snapshot, status, trigger_type, input,
                         trace_id, workspace_id)
       SELECT $1, w.id, w.definition, 'queued', 'manual', '{}', $3, $4 FROM workflows w
        WHERE w.id = $2`,
      [id, wf, randomUUID().replaceAll('-', ''), ws],
    );
    await db.pool.query(
      `INSERT INTO jobs (run_id, state, run_at, workspace_id) VALUES ($1, 'ready', now(), $2)`,
      [id, ws],
    );
    runs[ws] = id;
  }
  const url = new URL(db.url);
  url.username = LOGIN;
  url.password = PASSWORD;
  worker = new pg.Pool({ connectionString: url.toString(), max: 2 });
  worker.on('error', () => undefined);
});
afterAll(async () => {
  await worker.end();
  await db.drop();
});

/** The workspaces of the runs and jobs the worker role can see with `setting` in force. */
async function visible(setting: string | null): Promise<string[]> {
  const client = await worker.connect();
  try {
    await client.query('BEGIN');
    if (setting !== null) {
      await client.query(`SELECT set_config('relay.workspace_id', $1, true)`, [setting]);
    }
    const { rows } = await client.query<{ ws: string }>(
      `SELECT workspace_id AS ws FROM runs UNION ALL SELECT workspace_id FROM jobs ORDER BY 1`,
    );
    return rows.map((r) => r.ws);
  } finally {
    await client.query('ROLLBACK');
    client.release();
  }
}

describe('worker workspace policies (REQ-714 part three)', () => {
  it('REQ-714: the worker role reads one workspace, all under *, and none with no setting', async () => {
    expect(await visible('ws_wp')).toEqual(['ws_wp', 'ws_wp']);
    expect(await visible('*')).toEqual(['ws_default', 'ws_default', 'ws_wp', 'ws_wp']);
    expect(await visible(null)).toEqual([]);
  });

  it("REQ-714: acting in one workspace, the worker role can't write another's rows", async () => {
    const client = await worker.connect();
    try {
      await client.query('BEGIN');
      await client.query(`SELECT set_config('relay.workspace_id', 'ws_default', true)`);
      // Another workspace's run matches nothing, so the update changes no row.
      const moved = await client.query(`UPDATE runs SET status = 'running' WHERE id = $1`, [
        runs.ws_wp,
      ]);
      expect(moved.rowCount).toBe(0);
      await expect(
        client.query(
          `INSERT INTO steps (run_id, step_seq, node_id, node_type, status, workspace_id)
           VALUES ($1, 1, 'done', 'notify', 'running', 'ws_wp')`,
          [runs.ws_wp],
        ),
      ).rejects.toMatchObject({ code: '42501' });
    } finally {
      await client.query('ROLLBACK');
      client.release();
    }
  });

  it("REQ-714: no workspace can take '*' as its id", async () => {
    await expect(
      db.pool.query(`INSERT INTO workspaces (id, org_id, name) VALUES ('*', 'org_wp', 'x')`),
    ).rejects.toMatchObject({ code: '23514' });
  });

  it('REQ-714: every worker-reachable workspace table has the rule', async () => {
    const { rows } = await db.pool.query<{ tbl: string }>(
      `SELECT c.relname AS tbl
         FROM pg_class c
         JOIN pg_namespace n ON n.oid = c.relnamespace AND n.nspname = current_schema()
        WHERE c.relkind IN ('r', 'p') AND c.relrowsecurity
          AND EXISTS (SELECT 1 FROM pg_attribute a
                       WHERE a.attrelid = c.oid AND a.attname = 'workspace_id' AND NOT a.attisdropped)
          AND EXISTS (SELECT 1 FROM pg_policies p
                       WHERE p.schemaname = n.nspname AND p.tablename = c.relname
                         AND 'relay_worker' = ANY (p.roles) AND p.permissive = 'PERMISSIVE')
          AND NOT EXISTS (SELECT 1 FROM pg_policies p
                           WHERE p.schemaname = n.nspname AND p.tablename = c.relname
                             AND 'relay_worker' = ANY (p.roles) AND p.permissive = 'RESTRICTIVE')
        ORDER BY 1`,
    );
    expect(rows.map((r) => r.tbl)).toEqual([]);
  });

  it('REQ-714, REQ-742: only a worker transaction under * reads or stamps the org claim marks', async () => {
    const client = await db.pool.connect();
    try {
      await client.query('BEGIN');
      await client.query('SET LOCAL ROLE relay_worker');
      for (const ws of ['ws_default', null]) {
        await client.query('SAVEPOINT s');
        if (ws !== null)
          await client.query(`SELECT set_config('relay.workspace_id', $1, true)`, [ws]);
        const seen = await client.query('SELECT 1 FROM org_claim_marks');
        const stamped = await client.query(`UPDATE org_claim_marks SET served_at = now()`);
        expect([seen.rowCount, stamped.rowCount], String(ws)).toEqual([0, 0]);
        await client.query('ROLLBACK TO SAVEPOINT s');
      }
      await client.query(`SELECT set_config('relay.workspace_id', '*', true)`);
      expect((await client.query('SELECT 1 FROM org_claim_marks')).rowCount).toBeGreaterThan(0);
    } finally {
      await client.query('ROLLBACK');
      client.release();
    }
  });
});
