import { randomBytes } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { z } from 'zod';
import { Run, TriggerResponse } from '@relay/contract';
import { AUTH, startApi, type ApiHarness } from '../../../api/test/support/api-harness.js';
import { createTestDatabase, type TestDatabase } from '../../../../test/harness/test-db.js';
import { spawnWorker, type WorkerProcess } from '../../../../test/harness/worker-process.js';
import { migratePrism } from '../../src/migrate.js';
import { spawnGateway, type GatewayChild } from '../support/gateway-child.js';
import { prismLogin, signedInAdmin } from '../support/relay-admin.js';
import { startTlsProvider, type TlsProvider } from '../support/tls-provider.js';

// REQ-427 part four, D-1649: the REQ-570 kill drills on the BYOK path. A workspace run key calls
// a route with two steps, each a provider connection, through the gateway process; a real worker
// runs the step. One drill kills the gateway mid-call, the other kills the first provider
// mid-call. Each counts what the providers were paid and how often the step ran.

const WORKER = '../../apps/worker/src/main.ts';
const ADMIN_TOKEN = `prism-admin-${randomBytes(24).toString('hex')}`;
const RELAY_KEK = randomBytes(32).toString('base64');
const ROUTE = 'drill-route';
const MODEL = 'chat-model';
const SCHEMA = {
  type: 'object',
  properties: { category: { type: 'string', enum: ['refund', 'question'] } },
  required: ['category'],
  additionalProperties: false,
};
const keyA = `sk-drill-a-${randomBytes(16).toString('hex')}`;
const keyB = `sk-drill-b-${randomBytes(16).toString('hex')}`;

let tdb: TestDatabase;
let h: ApiHarness;
let first: TlsProvider;
let second: TlsProvider;
let gateway: GatewayChild;
let gatewayEnv: Record<string, string> = {};
let worker: WorkerProcess | undefined;
let runs = 0;
const cleanups: (() => Promise<unknown>)[] = [];

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const s = createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => {
      const addr = s.address();
      const port = typeof addr === 'object' && addr !== null ? addr.port : 0;
      s.close(() => {
        resolve(port);
      });
    });
  });
}

async function call(
  headers: Record<string, string>,
  method: 'GET' | 'POST' | 'PUT',
  url: string,
  body?: unknown,
) {
  const res = await h.app.inject({
    method,
    url,
    headers: body === undefined ? headers : { ...headers, 'content-type': 'application/json' },
    ...(body === undefined ? {} : { payload: JSON.stringify(body) }),
  });
  if (res.statusCode >= 300) throw new Error(`${method} ${url} answered ${res.body}`);
  return res;
}

async function connect(headers: Record<string, string>, provider: TlsProvider, apiKey: string) {
  const created = await call(headers, 'POST', '/ai/connections', {
    provider: 'drilltest',
    baseUrl: provider.baseUrl,
    models: [MODEL],
    apiKey,
  });
  const { id } = z.object({ id: z.uuid() }).parse(created.json());
  await call(headers, 'PUT', `/ai/connections/${id}/enabled`, { enabled: true });
  return id;
}

async function trigger(): Promise<string> {
  runs += 1;
  const res = await call(AUTH, 'POST', '/workflows/wf_routed_drill/trigger', {
    input: { n: runs },
  });
  return TriggerResponse.parse(res.json()).run_id;
}

async function waitForEnd(runId: string): Promise<Run> {
  const deadline = Date.now() + 60_000;
  for (;;) {
    const run = Run.parse((await call(AUTH, 'GET', `/runs/${runId}`)).json());
    if (run.status === 'succeeded' || run.status === 'failed') return run;
    if (Date.now() > deadline) throw new Error(`run ${runId} is still ${run.status}`);
    await new Promise((r) => setTimeout(r, 100));
  }
}

/** The route's upstream attempt outcomes in a slice of the gateway log, in order. */
function routeOutcomes(log: string): string[] {
  const line = z.object({
    msg: z.literal('upstream attempt'),
    route: z.string(),
    outcome: z.string(),
  });
  return log.split('\n').flatMap((raw) => {
    if (!raw.startsWith('{') || !raw.endsWith('}')) return [];
    const parsed = line.safeParse(JSON.parse(raw));
    return parsed.success && parsed.data.route === ROUTE ? [parsed.data.outcome] : [];
  });
}

/** Resolves once `provider` has received its `n`th call since `from`. */
async function arrived(provider: TlsProvider, from: number, n = 1): Promise<void> {
  const deadline = Date.now() + 30_000;
  while (provider.prompts.length - from < n) {
    if (Date.now() > deadline) throw new Error('the provider never got the call');
    await new Promise((r) => setTimeout(r, 20));
  }
}

/** The run's step rows with their answers, and the gateway's log rows for the step. */
async function evidence(runId: string) {
  const steps = await tdb.pool.query<{ status: string; attempt: number; category: string | null }>(
    `SELECT status, attempt, output->>'category' AS category FROM steps
     WHERE run_id = $1 ORDER BY step_seq`,
    [runId],
  );
  const rows = await tdb.pool.query<{ fallback: boolean; attempts: number; cost: string }>(
    `SELECT fallback, attempts, cost_micros::text AS cost FROM prism.requests
     WHERE idempotency_key = $1 ORDER BY created_at, id`,
    [`${runId}:1`],
  );
  return { steps: steps.rows, rows: rows.rows };
}

beforeAll(async () => {
  first = await startTlsProvider('{"category":"refund"}');
  cleanups.push(() => first.stop());
  second = await startTlsProvider('{"category":"question"}');
  cleanups.push(() => second.stop());
  first.accepted.add(keyA);
  second.accepted.add(keyB);
  // NODE_EXTRA_CA_CERTS names one file, so both providers' certificates go in it.
  const caDir = mkdtempSync(join(tmpdir(), 'drill-ca-'));
  cleanups.push(() => {
    rmSync(caDir, { recursive: true, force: true });
    return Promise.resolve();
  });
  const caFile = join(caDir, 'ca.pem');
  writeFileSync(caFile, readFileSync(first.caFile, 'utf8') + readFileSync(second.caFile, 'utf8'));

  tdb = await createTestDatabase();
  cleanups.push(() => tdb.drop());
  await migratePrism({ databaseUrl: tdb.url });
  const login = await prismLogin(tdb);
  cleanups.push(() => login.reset());
  const prices = {
    [MODEL]: { inputPerMillion: 1_000, outputPerMillion: 2_000, structuredOutput: true },
  };
  gatewayEnv = {
    RELAY_PROFILE: 'production',
    NODE_ENV: 'production',
    LOG_LEVEL: 'info',
    PRISM_PORT: String(await freePort()),
    PRISM_DATABASE_URL: login.url,
    PRISM_ADMIN_TOKEN: ADMIN_TOKEN,
    PRISM_PROVIDER_CONNECTIONS: 'true',
    PRISM_PROVIDER_KEK: randomBytes(32).toString('base64'),
    PRISM_PROVIDER_ALLOWLIST: JSON.stringify([
      { provider: 'drilltest', baseUrl: first.baseUrl, prices },
      { provider: 'drilltest', baseUrl: second.baseUrl, prices },
    ]),
    NODE_EXTRA_CA_CERTS: caFile,
    TEST_CONNECTION_ALLOW: `${first.allowEntry},${second.allowEntry}`,
  };
  gateway = await spawnGateway(gatewayEnv);
  // The current gateway, whichever drill restarted it.
  cleanups.push(() => gateway.stop());

  h = await startApi({
    database: tdb,
    env: {
      RELAY_PROFILE: 'production',
      RELAY_LOCAL_LOGIN: 'true',
      RELAY_SECRETS: 'true',
      RELAY_SECRETS_KEK: RELAY_KEK,
      RELAY_AI_GATEWAY: 'true',
      RELAY_PROVIDER_CONNECTIONS: 'true',
      AI_GATEWAY_ADMIN_URL: gateway.url,
      AI_GATEWAY_ADMIN_TOKEN: ADMIN_TOKEN,
    },
  });
  cleanups.push(() => h.close());
  const admin = await signedInAdmin(h);
  const a = await connect(admin, first, keyA);
  const b = await connect(admin, second, keyB);
  await call(admin, 'POST', `/ai/routes/${ROUTE}`, {
    steps: [
      { connectionId: a, model: MODEL, timeoutMs: 10_000, fallback: true },
      { connectionId: b, model: MODEL, timeoutMs: 10_000, fallback: false },
    ],
  });
  await call(admin, 'POST', '/ai/run-key');
  await call(AUTH, 'POST', '/workflows', {
    id: 'wf_routed_drill',
    name: 'Routed drill',
    trigger: { type: 'manual' },
    entry: 'sort',
    limits: { max_steps: 5 },
    ai_routes: { sort: ROUTE },
    nodes: [
      {
        id: 'sort',
        type: 'ai',
        params: { prompt: 'Sort ticket {{trigger.body.n}}', output_schema: SCHEMA },
        next: null,
      },
    ],
  });
  await call(AUTH, 'POST', '/workflows/wf_routed_drill/publish');

  worker = spawnWorker(WORKER, {
    NODE_ENV: 'production',
    LOG_LEVEL: 'info',
    DATABASE_URL: tdb.url,
    WORKER_ID: 'routed-drill',
    WORKER_POLL_MS: '100',
    // At least ~13 s of retries, so a slow gateway restart still fits inside the step's.
    HTTP_MAX_RETRIES: '10',
    RETRY_BASE_MS: '1000',
    RETRY_CAP_MS: '3000',
    RELAY_PROFILE: 'production',
    RELAY_SECRETS: 'true',
    RELAY_SECRETS_KEK: RELAY_KEK,
    RELAY_AI_GATEWAY: 'true',
    RELAY_PROVIDER_CONNECTIONS: 'true',
    AI_PROVIDER: 'prism',
    AI_BASE_URL: `${gateway.url}/v1`,
    AI_API_KEY: `relay-built-in-${randomBytes(16).toString('hex')}`,
    AI_MODEL: 'alpha-small',
  });
}, 120_000);

afterAll(async () => {
  await worker?.kill();
  let failed: Error | undefined;
  for (const undo of cleanups.reverse()) {
    try {
      await undo();
    } catch (err) {
      failed ??= err instanceof Error ? err : new Error('cleanup failed', { cause: err });
    }
  }
  if (failed !== undefined) throw failed;
}, 60_000);

it('REQ-427: a gateway killed mid-call on a routed step is retried by Relay, the step runs once and the provider count says 2', async () => {
  const fromA = first.prompts.length;
  const fromB = second.prompts.length;
  const release = first.holdAnswers();
  let runId: string;
  try {
    runId = await trigger();
    await arrived(first, fromA);
    await gateway.kill();
  } finally {
    release();
  }
  gateway = await spawnGateway(gatewayEnv);
  const run = await waitForEnd(runId);
  expect(run.status, JSON.stringify(run)).toBe('succeeded');
  // Counted, not claimed as free: the first provider was called twice for one step.
  expect(first.prompts.length - fromA).toBe(2);
  expect(second.prompts.length - fromB).toBe(0);
  const { steps, rows } = await evidence(runId);
  // One step row, answered by a later attempt: retries until the new gateway listens are refused.
  expect(steps.map((st) => [st.status, st.category])).toEqual([['succeeded', 'refund']]);
  expect(steps[0]?.attempt).toBeGreaterThanOrEqual(2);
  // The killed gateway never wrote its row; the retry did, and paid.
  expect(rows.map((r) => [r.fallback, r.cost === '0'])).toEqual([[false, false]]);
}, 120_000);

it("REQ-427: a provider killed mid-call fails over to the route's second step, and the step runs once", async () => {
  const fromA = first.prompts.length;
  const fromB = second.prompts.length;
  const logFrom = gateway.output().length;
  // Runs last: the first provider stays down after this drill.
  const release = first.holdAnswers();
  let runId: string;
  try {
    runId = await trigger();
    await arrived(first, fromA);
    // The first provider dies with the call open; its socket closes under the gateway.
    await first.stop();
  } finally {
    release();
  }
  const run = await waitForEnd(runId);
  expect(run.status, JSON.stringify(run)).toBe('succeeded');
  expect(first.prompts.length - fromA).toBe(1);
  expect(second.prompts.length - fromB).toBe(1);
  const { steps, rows } = await evidence(runId);
  // The second step's provider answered, so the step holds its answer.
  // Failover inside one Relay attempt.
  expect(steps).toEqual([{ status: 'succeeded', attempt: 1, category: 'question' }]);
  // A closed socket, not a leg timeout: the first leg failed as unavailable.
  expect(routeOutcomes(gateway.output().slice(logFrom)), gateway.output()).toEqual([
    'unavailable',
    'ok',
  ]);
  expect(rows.map((r) => [r.fallback, r.attempts, r.cost === '0'])).toEqual([[true, 2, false]]);
}, 120_000);
