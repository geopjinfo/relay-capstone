import { readdir } from 'node:fs/promises';
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { migrate } from '@relay/db';
import { insertWorkflow, newRunId } from '../../../../../test/harness/builders.js';
import { createTestDatabase, type TestDatabase } from '../../../../../test/harness/test-db.js';

// The fair claim (REQ-742) picks work org by org, so every job carries its org (REQ-741).
let db: TestDatabase;
let wfB: string;

beforeAll(async () => {
  db = await createTestDatabase();
  await db.pool.query(`INSERT INTO organizations (id, name) VALUES ('org_jo', 'B')`);
  await db.pool.query(`INSERT INTO workspaces (id, org_id, name) VALUES ('ws_jo', 'org_jo', 'B')`);
  wfB = await insertWorkflow(db.pool, { workspaceId: 'ws_jo' });
});
afterAll(async () => {
  await db.drop();
});

/** A queued run and its ready job in `ws`; the job names no org. */
async function queue(pool: pg.Pool, wf: string, ws: string): Promise<string> {
  const id = newRunId();
  await pool.query(
    `WITH r AS (
       INSERT INTO runs (id, workflow_id, definition_snapshot, status, trigger_type, input, trace_id,
                         workspace_id)
       SELECT $1, w.id, w.definition, 'queued', 'manual', '{}', 'trace', $3 FROM workflows w
        WHERE w.id = $2
       RETURNING id)
     INSERT INTO jobs (run_id, state, workspace_id) SELECT id, 'ready', $3 FROM r`,
    [id, wf, ws],
  );
  return id;
}

/**
 * Enqueues a run for `wf` as `role`, acting in `ws` and leaving the job's workspace to its
 * default, optionally naming an org; returns the stored org. Rolled back.
 */
async function enqueueAs(
  role: string,
  ws: string,
  wf: string,
  org: string | null = null,
): Promise<string | null> {
  const client: pg.PoolClient = await db.pool.connect();
  try {
    await client.query('BEGIN');
    await client.query(`SET LOCAL ROLE ${role}`);
    await client.query(`SELECT set_config('relay.workspace_id', $1, true)`, [ws]);
    const runId = `run_jo_${role}`;
    await client.query(
      `INSERT INTO runs (id, workflow_id, definition_snapshot, status, trigger_type, input, trace_id)
       SELECT $1, w.id, w.definition, 'queued', 'manual', '{}', 'trace' FROM workflows w WHERE w.id = $2`,
      [runId, wf],
    );
    const res = await client.query<{ org_id: string | null }>(
      `INSERT INTO jobs (run_id, state, org_id) VALUES ($1, 'ready', $2) RETURNING org_id`,
      [runId, org],
    );
    return res.rows[0]?.org_id ?? null;
  } finally {
    await client.query('ROLLBACK');
    client.release();
  }
}

describe('jobs org_id (0134, 0135)', () => {
  it("REQ-741: a new job gets its workspace's org without the writer naming it", async () => {
    const runA = await queue(db.pool, await insertWorkflow(db.pool), 'ws_default');
    const runB = await queue(db.pool, wfB, 'ws_jo');
    const { rows } = await db.pool.query<{ run_id: string; org_id: string }>(
      'SELECT run_id, org_id FROM jobs WHERE run_id = ANY($1) ORDER BY org_id',
      [[runA, runB]],
    );
    expect(rows).toEqual([
      { run_id: runA, org_id: 'org_default' },
      { run_id: runB, org_id: 'org_jo' },
    ]);
  });

  // Only the api enqueues; the worker has no INSERT on jobs (db-roles).
  it('REQ-741: the api role enqueues through the trigger, acting in one workspace', async () => {
    await expect(enqueueAs('relay_api', 'ws_jo', wfB)).resolves.toBe('org_jo');
  });

  it('REQ-741: the checks are validated, and the fair claim index is valid', async () => {
    const checks = await db.pool.query<{ conname: string; convalidated: boolean }>(
      `SELECT conname, convalidated FROM pg_constraint
        WHERE conrelid = 'jobs'::regclass AND conname IN ('jobs_org_id_present', 'jobs_org_fk')
        ORDER BY conname`,
    );
    expect(checks.rows).toEqual([
      { conname: 'jobs_org_fk', convalidated: true },
      { conname: 'jobs_org_id_present', convalidated: true },
    ]);
    const idx = await db.pool.query<{ def: string; valid: boolean }>(
      `SELECT pg_get_indexdef(indexrelid) AS def, indisvalid AS valid FROM pg_index
        WHERE indexrelid = to_regclass('jobs_ready_org_run_at_idx')`,
    );
    expect(idx.rows).toHaveLength(1);
    expect(idx.rows[0]?.valid).toBe(true);
    expect(idx.rows[0]?.def).toMatch(/\(org_id, run_at\) WHERE \(state = 'ready'/);
  });

  it("REQ-741: an org the writer names is replaced by the workspace's, on insert and update", async () => {
    const run = await queue(db.pool, wfB, 'ws_jo');
    const { rows } = await db.pool.query<{ org_id: string }>(
      `UPDATE jobs SET org_id = 'org_default' WHERE run_id = $1 RETURNING org_id`,
      [run],
    );
    expect(rows).toEqual([{ org_id: 'org_jo' }]);
    await expect(enqueueAs('relay_api', 'ws_jo', wfB, 'org_default')).resolves.toBe('org_jo');
  });

  // D-2020: a job whose org isn't its workspace's org (a workspace moved without its jobs) is
  // hidden from the api, so the org policy is live and not only the workspace one.
  it("REQ-741: the api sees only jobs whose org is its workspace's org", async () => {
    const run = await queue(db.pool, wfB, 'ws_jo');
    const client: pg.PoolClient = await db.pool.connect();
    const seen = async (): Promise<number> => {
      await client.query('SAVEPOINT s');
      await client.query('SET LOCAL ROLE relay_api');
      await client.query(`SELECT set_config('relay.workspace_id', 'ws_jo', true)`);
      const res = await client.query('SELECT 1 FROM jobs WHERE run_id = $1', [run]);
      await client.query('ROLLBACK TO SAVEPOINT s');
      return res.rowCount ?? 0;
    };
    try {
      await client.query('BEGIN');
      expect(await seen()).toBe(1);
      await client.query('ALTER TABLE jobs DISABLE TRIGGER jobs_org_default');
      await client.query(`UPDATE jobs SET org_id = 'org_default' WHERE run_id = $1`, [run]);
      expect(await seen()).toBe(0);
    } finally {
      await client.query('ROLLBACK');
      client.release();
    }
  });

  it('REQ-741: a job whose workspace has no org row is refused', async () => {
    const run = await queue(db.pool, wfB, 'ws_jo');
    await db.pool.query('DELETE FROM jobs WHERE run_id = $1', [run]);
    await expect(
      db.pool.query(
        `INSERT INTO jobs (run_id, state, workspace_id) VALUES ($1, 'ready', 'ws_missing')`,
        [run],
      ),
    ).rejects.toThrow(/jobs_org_id_present/);
  });
});

it('REQ-741: jobs written before the column get their org on upgrade', async () => {
  const old = await createTestDatabase({ empty: true });
  try {
    const files = (await readdir(new URL('../../../migrations/', import.meta.url))).sort();
    await migrate({
      databaseUrl: old.url,
      count: files.findIndex((f) => f.endsWith('_jobs_org_id.sql')),
    });
    await old.pool.query(`INSERT INTO organizations (id, name) VALUES ('org_up', 'B')`);
    await old.pool.query(
      `INSERT INTO workspaces (id, org_id, name) VALUES ('ws_up', 'org_up', 'B')`,
    );
    const a = await queue(old.pool, await insertWorkflow(old.pool), 'ws_default');
    const b = await queue(
      old.pool,
      await insertWorkflow(old.pool, { workspaceId: 'ws_up' }),
      'ws_up',
    );
    await old.pool.query(`UPDATE jobs SET state = 'done' WHERE run_id = $1`, [b]);
    await migrate({ databaseUrl: old.url });
    const { rows } = await old.pool.query<{ run_id: string; org_id: string }>(
      'SELECT run_id, org_id FROM jobs ORDER BY org_id',
    );
    expect(rows).toEqual([
      { run_id: a, org_id: 'org_default' },
      { run_id: b, org_id: 'org_up' },
    ]);
  } finally {
    await old.drop();
  }
});
