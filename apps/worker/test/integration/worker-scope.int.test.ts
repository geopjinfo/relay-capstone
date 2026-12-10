import { randomBytes, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { createTestDatabase, type TestDatabase } from '../../../../test/harness/test-db.js';
import { composeWorker } from '../../src/compose.js';
import { loadWorkerConfig } from '../../src/config.js';

// REQ-714 part two (D-2018): the product worker sets `relay.workspace_id` in every transaction
// it runs for a lease to the run's own workspace, and to '*' only for the claim. A trigger on the
// engine tables records the setting each write saw. The worker connects as a relay_worker login,
// so part three's restrictive policies (D-2019) hold for the whole lease.
const PASSWORD = randomBytes(12).toString('hex');
const LOGIN = `relay_worker_sc_${randomBytes(4).toString('hex')}`;
let db: TestDatabase;
beforeAll(async () => {
  db = await createTestDatabase();
  await db.pool.query(`
    CREATE TABLE scope_seen (tbl text, row_workspace text, setting text);
    CREATE FUNCTION note_scope() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER AS $$
    BEGIN
      INSERT INTO scope_seen
        VALUES (TG_TABLE_NAME, NEW.workspace_id, current_setting('relay.workspace_id', true));
      RETURN NEW;
    END $$;
    CREATE TRIGGER note_scope AFTER INSERT OR UPDATE ON runs FOR EACH ROW EXECUTE FUNCTION note_scope();
    CREATE TRIGGER note_scope AFTER INSERT OR UPDATE ON steps FOR EACH ROW EXECUTE FUNCTION note_scope();
    CREATE TRIGGER note_scope AFTER INSERT OR UPDATE ON jobs FOR EACH ROW EXECUTE FUNCTION note_scope();
    CREATE TRIGGER note_scope AFTER INSERT OR UPDATE ON approvals FOR EACH ROW EXECUTE FUNCTION note_scope();
    INSERT INTO organizations (id, name) VALUES ('org_tb', 'B');
    INSERT INTO workspaces (id, org_id, name) VALUES ('ws_tb', 'org_tb', 'B');
    CREATE ROLE ${LOGIN} LOGIN PASSWORD '${PASSWORD}' IN ROLE relay_worker;
  `);
});
afterAll(async () => {
  await db.drop();
});

function workerUrl(): string {
  const url = new URL(db.url);
  url.username = LOGIN;
  url.password = PASSWORD;
  return url.toString();
}

const GATED = {
  name: 'Gated',
  trigger: { type: 'manual' },
  entry: 'gate',
  limits: { max_steps: 5 },
  nodes: [
    { id: 'gate', type: 'approval', params: { message: 'ok?' }, next: 'done' },
    { id: 'done', type: 'notify', params: { channel: 'chat', to: '#t', message: 'x' } },
  ],
};

/** A published approval-only workflow and a due run of it, both in `workspaceId`. */
async function queuedRun(workspaceId: string): Promise<string> {
  const workflowId = `wf_scope_${workspaceId}_${randomBytes(3).toString('hex')}`;
  const runId = `run_${randomUUID()}`;
  const definition = { ...GATED, id: workflowId };
  await db.pool.query(
    `WITH w AS (
       INSERT INTO workflows (id, name, status, definition, published_at, published_version,
                              workspace_id)
       VALUES ($1, 'Gated', 'published', $2, now(), 1, $3)
       RETURNING id, workspace_id, definition)
     INSERT INTO workflow_versions (workspace_id, workflow_id, version, definition)
     SELECT workspace_id, id, 1, definition FROM w`,
    [workflowId, definition, workspaceId],
  );
  await db.pool.query(
    `INSERT INTO runs (id, workflow_id, definition_snapshot, status, trigger_type, input, trace_id,
                       workspace_id, current_node_id)
     VALUES ($1, $2, $3, 'queued', 'manual', '{}', $4, $5, 'gate')`,
    [runId, workflowId, definition, randomUUID().replaceAll('-', ''), workspaceId],
  );
  await db.pool.query(
    `INSERT INTO jobs (run_id, state, run_at, workspace_id) VALUES ($1, 'ready', now(), $2)`,
    [runId, workspaceId],
  );
  return runId;
}

async function waitParked(runIds: readonly string[]): Promise<void> {
  const deadline = Date.now() + 15_000;
  for (;;) {
    const { rows } = await db.pool.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM runs WHERE id = ANY($1) AND status = 'waiting_approval'`,
      [runIds],
    );
    if (rows[0]?.n === runIds.length) return;
    if (Date.now() > deadline) throw new Error('runs did not park at their gate');
    await new Promise((r) => setTimeout(r, 50));
  }
}

it("REQ-714: every lease transaction acts in the run's workspace, and only the claim spans workspaces", async () => {
  // Written before the worker starts, so the trigger sees only the worker's own writes after.
  const runs = [await queuedRun('ws_default'), await queuedRun('ws_tb')];
  await db.pool.query('TRUNCATE scope_seen');
  const worker = composeWorker(
    loadWorkerConfig({
      NODE_ENV: 'test',
      LOG_LEVEL: 'warn',
      DATABASE_URL: workerUrl(),
      WORKER_ID: 'scope-1',
      WORKER_POLL_MS: '50',
      WORKER_DRAIN_MS: '1000',
      AI_MODEL: 'alpha-small',
      AI_API_KEY: 'mock-key',
    }),
  );
  try {
    await waitParked(runs);
    // The queue gauges count every workspace's jobs, outside any lease.
    const scraped = await worker.metrics.registry.metrics();
    expect(scraped).toMatch(/relay_queue_depth\{state="parked"\} 2/);
  } finally {
    await worker.shutdown.stop();
    await worker.shutdown.close();
  }
  const { rows } = await db.pool.query<{ tbl: string; row_workspace: string; setting: string }>(
    'SELECT tbl, row_workspace, setting FROM scope_seen',
  );
  // Each run was claimed (a jobs and a runs write under '*') and then parked at its gate.
  for (const ws of ['ws_default', 'ws_tb']) {
    const mine = rows.filter((r) => r.row_workspace === ws);
    expect(
      mine
        .filter((r) => r.setting === '*')
        .map((r) => r.tbl)
        .sort(),
    ).toEqual(['jobs', 'runs']);
    const leased = mine.filter((r) => r.setting !== '*');
    expect(new Set(leased.map((r) => r.tbl))).toEqual(
      new Set(['approvals', 'jobs', 'runs', 'steps']),
    );
    expect(leased.every((r) => r.setting === ws)).toBe(true);
  }
  expect(rows.every((r) => r.setting === '*' || r.setting === r.row_workspace)).toBe(true);
}, 30_000);

// A batch claim under '*' can take capped runs from two workspaces; ending the first scopes its
// transaction to that workspace, so each is ended in its own transaction instead (REQ-714).
it('REQ-714, REQ-058: a batch claim ends capped runs from two workspaces, as the worker role', async () => {
  await db.pool.query(
    `UPDATE jobs SET state = 'done', lease_owner = NULL, lease_expires_at = NULL`,
  );
  const runs = [await queuedRun('ws_default'), await queuedRun('ws_tb')];
  await db.pool.query(
    `UPDATE runs SET status = 'running', started_at = now(), reclaim_count = 10 WHERE id = ANY($1)`,
    [runs],
  );
  await db.pool.query(
    `UPDATE jobs SET state = 'leased', lease_owner = 'dead', lease_version = 3,
                     lease_expires_at = now() - interval '1 second'
      WHERE run_id = ANY($1)`,
    [runs],
  );
  const worker = composeWorker(
    loadWorkerConfig({
      NODE_ENV: 'test',
      LOG_LEVEL: 'warn',
      DATABASE_URL: workerUrl(),
      WORKER_ID: 'scope-batch',
      WORKER_POLL_MS: '50',
      WORKER_DRAIN_MS: '1000',
      WORKER_CONCURRENCY: '4',
      RELAY_CLAIM_BATCH: '4',
      AI_MODEL: 'alpha-small',
      AI_API_KEY: 'mock-key',
    }),
  );
  try {
    const deadline = Date.now() + 15_000;
    for (;;) {
      const { rows } = await db.pool.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM runs WHERE id = ANY($1) AND status = 'failed'`,
        [runs],
      );
      if (rows[0]?.n === runs.length) break;
      if (Date.now() > deadline) throw new Error('capped runs were not ended');
      await new Promise((r) => setTimeout(r, 50));
    }
  } finally {
    await worker.shutdown.stop();
    await worker.shutdown.close();
  }
  const { rows } = await db.pool.query<{ workspace_id: string; code: string; state: string }>(
    `SELECT r.workspace_id, r.error->>'code' AS code, j.state
       FROM runs r JOIN jobs j ON j.run_id = r.id WHERE r.id = ANY($1) ORDER BY 1`,
    [runs],
  );
  expect(rows).toEqual([
    { workspace_id: 'ws_default', code: 'max_reclaims_exceeded', state: 'done' },
    { workspace_id: 'ws_tb', code: 'max_reclaims_exceeded', state: 'done' },
  ]);
}, 30_000);
