import { randomBytes, randomUUID } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { createTestDatabase, type TestDatabase } from '../../../../test/harness/test-db.js';
import { composeWorker } from '../../src/compose.js';
import { loadWorkerConfig } from '../../src/config.js';

// REQ-719 part two: on a multi-mode worker, RELAY_ORG_EGRESS_ALLOW lets the demo org's http step
// reach a host:port the guard otherwise refuses, here a local server standing in for the stack's
// mock world, while the same step in another org still fails destination_blocked. The worker
// connects as a relay_worker login, as compose.multi.yaml runs it.
const PASSWORD = randomBytes(12).toString('hex');
const LOGIN = `relay_worker_eg_${randomBytes(4).toString('hex')}`;
let db: TestDatabase;
let server: Server;
let port: number;
const hits: string[] = [];

beforeAll(async () => {
  db = await createTestDatabase();
  await db.pool.query(`
    INSERT INTO organizations (id, name) VALUES ('org_trial', 'Demo'), ('org_other', 'Other');
    INSERT INTO workspaces (id, org_id, name)
      VALUES ('ws_trial', 'org_trial', 'Demo'), ('ws_other', 'org_other', 'Other');
    CREATE ROLE ${LOGIN} LOGIN PASSWORD '${PASSWORD}' IN ROLE relay_worker;
  `);
  server = createServer((req, res) => {
    hits.push(req.url ?? '');
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ ok: true }));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('test server has no port');
  port = address.port;
});
afterAll(async () => {
  await new Promise<void>((resolve) => {
    server.close(() => {
      resolve();
    });
  });
  await db.drop();
});

/**
 * The worker's login on the test server. Multi mode denies DATABASE_URL's host, so a loopback
 * literal there would also deny the test server's address; the name keeps the two apart.
 */
function workerUrl(): string {
  const url = new URL(db.url);
  url.username = LOGIN;
  url.password = PASSWORD;
  if (url.hostname === '127.0.0.1') url.hostname = 'localhost';
  return url.toString();
}

/** A published one-step http workflow and a due run of it, both in `workspaceId`. */
async function queuedRun(workspaceId: string): Promise<string> {
  const workflowId = `wf_egress_${workspaceId}_${randomBytes(3).toString('hex')}`;
  const runId = `run_${randomUUID()}`;
  const definition = {
    id: workflowId,
    name: 'Order lookup',
    trigger: { type: 'manual' },
    entry: 'lookup',
    limits: { max_steps: 3 },
    nodes: [
      {
        id: 'lookup',
        type: 'http_request',
        params: { method: 'GET', url: `http://127.0.0.1:${String(port)}/orders/${workspaceId}` },
        next: null,
      },
    ],
  };
  await db.pool.query(
    `WITH w AS (
       INSERT INTO workflows (id, name, status, definition, published_at, published_version,
                              workspace_id)
       VALUES ($1, 'Order lookup', 'published', $2, now(), 1, $3)
       RETURNING id, workspace_id, definition)
     INSERT INTO workflow_versions (workspace_id, workflow_id, version, definition)
     SELECT workspace_id, id, 1, definition FROM w`,
    [workflowId, definition, workspaceId],
  );
  await db.pool.query(
    `INSERT INTO runs (id, workflow_id, definition_snapshot, status, trigger_type, input, trace_id,
                       workspace_id, current_node_id)
     VALUES ($1, $2, $3, 'queued', 'manual', '{}', $4, $5, 'lookup')`,
    [runId, workflowId, definition, randomUUID().replaceAll('-', ''), workspaceId],
  );
  await db.pool.query(
    `INSERT INTO jobs (run_id, state, run_at, workspace_id) VALUES ($1, 'ready', now(), $2)`,
    [runId, workspaceId],
  );
  return runId;
}

async function finished(
  runIds: readonly string[],
): Promise<Map<string, { status: string; code: string | null }>> {
  const deadline = Date.now() + 15_000;
  for (;;) {
    const { rows } = await db.pool.query<{ id: string; status: string; code: string | null }>(
      `SELECT id, status, error->>'code' AS code FROM runs
        WHERE id = ANY($1) AND status IN ('succeeded', 'failed')`,
      [runIds],
    );
    if (rows.length === runIds.length)
      return new Map(rows.map((r) => [r.id, { status: r.status, code: r.code }]));
    if (Date.now() > deadline) throw new Error('runs did not finish');
    await new Promise((r) => setTimeout(r, 50));
  }
}

it("REQ-719: the demo org's http step reaches its allowed host:port; the same step in another org fails destination_blocked", async () => {
  const trial = await queuedRun('ws_trial');
  const other = await queuedRun('ws_other');
  const worker = composeWorker(
    loadWorkerConfig({
      NODE_ENV: 'test',
      LOG_LEVEL: 'warn',
      DATABASE_URL: workerUrl(),
      WORKER_ID: 'egress-1',
      WORKER_POLL_MS: '50',
      WORKER_DRAIN_MS: '1000',
      AI_MODEL: 'alpha-small',
      AI_API_KEY: 'mock-key',
      RELAY_PROFILE: 'production',
      RELAY_TENANCY: 'multi',
      RELAY_EMAIL_TRANSPORT: 'smtp',
      RELAY_SMTP_URL: 'smtps://relay@mail.example.com',
      RELAY_EMAIL_FROM: 'Relay <relay@example.com>',
      // The default metrics bind is 127.0.0.1, which multi mode protects like any service host.
      METRICS_HOST: '0.0.0.0',
      RELAY_ORG_EGRESS_ALLOW: `org_trial=127.0.0.1:${String(port)}`,
    }),
  );
  let runs: Awaited<ReturnType<typeof finished>>;
  try {
    runs = await finished([trial, other]);
  } finally {
    await worker.shutdown.stop();
    await worker.shutdown.close();
  }
  expect(runs.get(trial)).toEqual({ status: 'succeeded', code: null });
  expect(runs.get(other)).toEqual({ status: 'failed', code: 'destination_blocked' });
  expect(hits).toEqual(['/orders/ws_trial']);
}, 30_000);
