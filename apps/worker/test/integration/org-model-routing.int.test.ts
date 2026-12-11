import { randomBytes, randomUUID } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { createTestDatabase, type TestDatabase } from '../../../../test/harness/test-db.js';
import { composeWorker } from '../../src/compose.js';
import { loadWorkerConfig } from '../../src/config.js';
import type * as LoggerModule from '../../src/observability/logger.js';

// REQ-719 part three: one multi-mode worker, three orgs. RELAY_ORG_AI_BASE_URL sends org_a's and
// org_b's model steps each to its own scripted model, and org_c's to the install's model, as
// it was before. The worker connects as a relay_worker login, as compose.multi.yaml runs it.
const PASSWORD = randomBytes(12).toString('hex');
const LOGIN = `relay_worker_mr_${randomBytes(4).toString('hex')}`;
const OPERATOR_KEY = `operator-${randomBytes(6).toString('hex')}`;
let db: TestDatabase;

// Every line the worker logs, so the start line's routes can be read back.
const logged = vi.hoisted((): string[] => []);
vi.mock('../../src/observability/logger.js', async (importOriginal) => {
  const real = await importOriginal<typeof LoggerModule>();
  return {
    ...real,
    createLogger: (...[config, , reporter]: Parameters<typeof real.createLogger>) =>
      real.createLogger(config, { write: (line: string) => void logged.push(line) }, reporter),
  };
});

interface Model {
  readonly server: Server;
  readonly url: string;
  /** The prompt and Authorization header of every call it answered. */
  readonly calls: { prompt: string; auth: string | undefined }[];
}
const models = new Map<'a' | 'b' | 'install', Model>();

// Model a holds its answer until model b has a call, so org_a's and org_b's leases are provably
// open at the same time on the one worker.
let bCalled: () => void = () => undefined;
let bSeen = false;
let aAnsweredAfterB = false;
const bHasCall = new Promise<void>((resolve) => {
  bCalled = resolve;
});

/** An OpenAI-compatible chat endpoint that always answers `{"label": <label>}`. */
async function scriptedModel(label: string): Promise<Model> {
  const calls: Model['calls'] = [];
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (c: Buffer) => (body += c.toString()));
    req.on('end', () => {
      const parsed: unknown = JSON.parse(body);
      const messages =
        typeof parsed === 'object' &&
        parsed !== null &&
        'messages' in parsed &&
        Array.isArray(parsed.messages)
          ? parsed.messages
          : [];
      calls.push({
        prompt: JSON.stringify(messages),
        auth: req.headers.authorization,
      });
      if (label === 'b') {
        bSeen = true;
        bCalled();
      }
      const answer = () => {
        res.setHeader('content-type', 'application/json');
        res.end(
          JSON.stringify({
            id: 'cmpl',
            model: `scripted-${label}`,
            choices: [
              {
                message: { role: 'assistant', content: JSON.stringify({ label }) },
                finish_reason: 'stop',
              },
            ],
            usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 },
          }),
        );
      };
      if (label !== 'a') answer();
      else
        void Promise.race([bHasCall, new Promise((r) => setTimeout(r, 5_000))]).then(() => {
          aAnsweredAfterB = bSeen;
          answer();
        });
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('model has no port');
  return { server, url: `http://127.0.0.1:${String(address.port)}/v1`, calls };
}

beforeAll(async () => {
  db = await createTestDatabase();
  await db.pool.query(`
    INSERT INTO organizations (id, name) VALUES ('org_a', 'A'), ('org_b', 'B'), ('org_c', 'C');
    INSERT INTO workspaces (id, org_id, name)
      VALUES ('ws_a', 'org_a', 'A'), ('ws_b', 'org_b', 'B'), ('ws_c', 'org_c', 'C');
    CREATE ROLE ${LOGIN} LOGIN PASSWORD '${PASSWORD}' IN ROLE relay_worker;
  `);
  models.set('a', await scriptedModel('a'));
  models.set('b', await scriptedModel('b'));
  models.set('install', await scriptedModel('install'));
});
afterAll(async () => {
  for (const m of models.values())
    await new Promise<void>((resolve) => {
      m.server.close(() => {
        resolve();
      });
    });
  await db.drop();
});

function model(name: 'a' | 'b' | 'install'): Model {
  const m = models.get(name);
  if (m === undefined) throw new Error(`no model ${name}`);
  return m;
}

/** The worker's login. Multi mode denies DATABASE_URL's host, so keep it apart from 127.0.0.1. */
function workerUrl(): string {
  const url = new URL(db.url);
  url.username = LOGIN;
  url.password = PASSWORD;
  if (url.hostname === '127.0.0.1') url.hostname = 'localhost';
  return url.toString();
}

const sortNode = (id: string, prompt: string, next: string | null) => ({
  id,
  type: 'ai',
  params: {
    prompt,
    output_schema: {
      type: 'object',
      properties: { label: { type: 'string', enum: ['a', 'b', 'install'] } },
      required: ['label'],
      additionalProperties: false,
    },
  },
  next,
});

/**
 * A published `ai` workflow and a due run of it, both in `workspaceId`. ws_a's has a second model
 * step, whose org is chosen after org_b's lease is open (model a's first answer waits for b).
 */
async function queuedRun(workspaceId: string): Promise<string> {
  const workflowId = `wf_route_${workspaceId}_${randomBytes(3).toString('hex')}`;
  const runId = `run_${randomUUID()}`;
  const definition = {
    id: workflowId,
    name: 'Sort',
    trigger: { type: 'manual' },
    entry: 'sort',
    limits: { max_steps: 3 },
    nodes:
      workspaceId === 'ws_a'
        ? [
            sortNode('sort', `Sort the ticket from ${workspaceId}`, 'check'),
            sortNode('check', `Check the ticket from ${workspaceId}`, null),
          ]
        : [sortNode('sort', `Sort the ticket from ${workspaceId}`, null)],
  };
  await db.pool.query(
    `WITH w AS (
       INSERT INTO workflows (id, name, status, definition, published_at, published_version,
                              workspace_id)
       VALUES ($1, 'Sort', 'published', $2, now(), 1, $3)
       RETURNING id, workspace_id, definition)
     INSERT INTO workflow_versions (workspace_id, workflow_id, version, definition)
     SELECT workspace_id, id, 1, definition FROM w`,
    [workflowId, definition, workspaceId],
  );
  await db.pool.query(
    `INSERT INTO runs (id, workflow_id, definition_snapshot, status, trigger_type, input, trace_id,
                       workspace_id, current_node_id)
     VALUES ($1, $2, $3, 'queued', 'manual', '{}', $4, $5, 'sort')`,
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
): Promise<Map<string, { status: string; label: unknown }>> {
  const deadline = Date.now() + 15_000;
  for (;;) {
    const { rows } = await db.pool.query<{ id: string; status: string; label: unknown }>(
      `SELECT r.id, r.status, s.output->'label' AS label
         FROM runs r LEFT JOIN steps s ON s.run_id = r.id AND s.node_id = 'sort'
        WHERE r.id = ANY($1) AND r.status IN ('succeeded', 'failed')`,
      [runIds],
    );
    if (rows.length === runIds.length)
      return new Map(rows.map((r) => [r.id, { status: r.status, label: r.label }]));
    if (Date.now() > deadline) throw new Error('runs did not finish');
    await new Promise((r) => setTimeout(r, 50));
  }
}

/** A multi-mode worker as compose.multi.yaml runs it, on `provider`, routing `routes`. */
function startWorker(provider: 'mock' | 'direct', routes: string) {
  return composeWorker(
    loadWorkerConfig({
      NODE_ENV: 'test',
      LOG_LEVEL: 'info',
      DATABASE_URL: workerUrl(),
      WORKER_ID: 'model-route-1',
      WORKER_POLL_MS: '50',
      WORKER_CONCURRENCY: '3',
      DATABASE_POOL_MAX: '6',
      RELAY_COST_LEDGER: 'true',
      WORKER_DRAIN_MS: '1000',
      AI_BASE_URL: model('install').url,
      AI_MODEL: 'alpha-small',
      AI_API_KEY: OPERATOR_KEY,
      RELAY_PROFILE: 'production',
      RELAY_TENANCY: 'multi',
      RELAY_EMAIL_TRANSPORT: 'smtp',
      RELAY_SMTP_URL: 'smtps://relay@mail.example.com',
      RELAY_EMAIL_FROM: 'Relay <relay@example.com>',
      METRICS_HOST: '0.0.0.0',
      AI_PROVIDER: provider,
      RELAY_ORG_AI_BASE_URL: routes,
    }),
  );
}

it("REQ-719: each routed org's model step is answered by its own model while their leases overlap, an unrouted org's by the install's, and only the install's gets the operator's key or a ledger row", async () => {
  const a = await queuedRun('ws_a');
  const b = await queuedRun('ws_b');
  const c = await queuedRun('ws_c');
  const worker = startWorker('mock', `org_a=${model('a').url},org_b=${model('b').url}`);
  let runs: Awaited<ReturnType<typeof finished>>;
  try {
    runs = await finished([a, b, c]);
  } finally {
    await worker.shutdown.stop();
    await worker.shutdown.close();
  }
  expect(runs.get(a)).toEqual({ status: 'succeeded', label: 'a' });
  expect(runs.get(b)).toEqual({ status: 'succeeded', label: 'b' });
  expect(runs.get(c)).toEqual({ status: 'succeeded', label: 'install' });
  expect(
    model('a')
      .calls.map((x) => x.prompt)
      .join(),
  ).toContain('from ws_a');
  expect(
    model('b')
      .calls.map((x) => x.prompt)
      .join(),
  ).toContain('from ws_b');
  expect(
    model('install')
      .calls.map((x) => x.prompt)
      .join(),
  ).toContain('from ws_c');
  // org_a's second step chose its org while org_b's lease was open, and still went to model a.
  expect(
    model('a')
      .calls.map((x) => x.prompt)
      .join(),
  ).toContain('Check the ticket from ws_a');
  expect(model('a').calls.length).toBe(2);
  expect(model('b').calls.length).toBe(1);
  for (const name of ['a', 'b'] as const)
    expect(model(name).calls.every((x) => x.auth !== `Bearer ${OPERATOR_KEY}`)).toBe(true);
  expect(model('install').calls).toEqual([
    expect.objectContaining({ auth: `Bearer ${OPERATOR_KEY}` }),
  ]);
  // Model a answered only after model b had its call: both leases were open at once.
  expect(aAnsweredAfterB).toBe(true);
  // A routed call spends none of the operator's money, so it is never booked; the install's
  // call is booked as before, not on the operator's key (a mock worker spends none).
  const ledger = await db.pool.query<{ workspace_id: string; operator_key: boolean }>(
    'SELECT workspace_id, operator_key FROM ai_cost_ledger ORDER BY workspace_id',
  );
  expect(ledger.rows).toEqual([{ workspace_id: 'ws_c', operator_key: false }]);
  // The start line names each routed org and its host, never the route's path.
  const start = logged.flatMap((l) => {
    const line: unknown = JSON.parse(l);
    return typeof line === 'object' &&
      line !== null &&
      'msg' in line &&
      line.msg === 'per-org model routing' &&
      'ai_org_routes' in line
      ? [line.ai_org_routes]
      : [];
  });
  expect(start).toEqual([
    [
      { org_id: 'org_a', host: new URL(model('a').url).host },
      { org_id: 'org_b', host: new URL(model('b').url).host },
    ],
  ]);
  expect(JSON.stringify(start)).not.toContain('/v1');
}, 30_000);

it("REQ-719: on AI_PROVIDER=direct with the cost ledger on, a routed org's steps still go to its model and book nothing", async () => {
  const before = { a: model('a').calls.length, install: model('install').calls.length };
  const a = await queuedRun('ws_a');
  const worker = startWorker('direct', `org_a=${model('a').url}`);
  let runs: Awaited<ReturnType<typeof finished>>;
  try {
    runs = await finished([a]);
  } finally {
    await worker.shutdown.stop();
    await worker.shutdown.close();
  }
  expect(runs.get(a)).toEqual({ status: 'succeeded', label: 'a' });
  const calls = model('a').calls.slice(before.a);
  expect(calls).toHaveLength(2);
  expect(calls.every((x) => x.auth !== `Bearer ${OPERATOR_KEY}`)).toBe(true);
  expect(model('install').calls).toHaveLength(before.install);
  const booked = await db.pool.query(
    `SELECT 1 FROM ai_cost_ledger WHERE run_id = $1
     UNION ALL SELECT 1 FROM ai_operator_usage WHERE workspace_id = 'ws_a'`,
    [a],
  );
  expect(booked.rowCount).toBe(0);
}, 30_000);
