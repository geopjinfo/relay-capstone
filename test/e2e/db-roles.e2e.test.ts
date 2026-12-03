import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { migratePrism } from '../../apps/prism-lite/src/migrate.js';
import { createPrismPool, PRISM_POOL_MAX } from '../../apps/prism-lite/src/database.js';
import { ApprovalList, Run, TriggerResponse } from '@relay/contract';
import { LOCK_WAIT_MS, startMockWorld, type MockWorld } from '../harness/mock-world.js';
import { createTestDatabase, type TestDatabase } from '../harness/test-db.js';
import {
  startStack,
  STACK_STOP_MS,
  STACK_TOKEN,
  type InProcessStack,
} from './support/in-process-stack.js';

// The approval -> refund example with the api and the worker each logged in as its own role
// (REQ-218): a privilege either one is missing fails a step the run needs. The api's role sees
// only the workspace its transaction sets (REQ-219), so an api path that forgot to set it fails too.
const WORKFLOW: unknown = JSON.parse(
  readFileSync(new URL('../../examples/refund-approval/workflow.json', import.meta.url), 'utf8'),
);
const WORKFLOW_ID = 'wf_refund_approval';
const AUTH = { authorization: `Bearer ${STACK_TOKEN}` };
const suffix = randomBytes(4).toString('hex');
const LOGINS = { relay_api: `relay_api_e2e_${suffix}`, relay_worker: `relay_worker_e2e_${suffix}` };
const PASSWORD = randomBytes(12).toString('hex');

let db: TestDatabase | undefined;
let world: MockWorld | undefined;
let stack: InProcessStack | undefined;

function urlAs(login: string): string {
  if (db === undefined) throw new Error('no database');
  const u = new URL(db.url);
  u.username = login;
  u.password = PASSWORD;
  return u.toString();
}

async function api(method: string, path: string, body?: unknown): Promise<Response> {
  if (stack === undefined) throw new Error('stack not started');
  return fetch(`${stack.url}${path}`, {
    method,
    headers: body === undefined ? AUTH : { ...AUTH, 'content-type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

async function waitForRun(runId: string, status: Run['status']): Promise<Run> {
  const deadline = Date.now() + 30_000;
  for (;;) {
    const run = Run.parse(await (await api('GET', `/runs/${runId}`)).json());
    if (run.status === status) return run;
    if (Date.now() > deadline) throw new Error(`run ${runId} is ${run.status}, not ${status}`);
    await new Promise((r) => setTimeout(r, 100));
  }
}

async function parkedRun(orderId: string): Promise<{ runId: string; approvalId: string }> {
  const res = await api('POST', `/workflows/${WORKFLOW_ID}/trigger`, {
    input: { order_id: orderId, customer_email: 'arjun@example.com', reason: 'Cracked' },
  });
  expect(res.status).toBe(202);
  const runId = TriggerResponse.parse(await res.json()).run_id;
  await waitForRun(runId, 'waiting_approval');
  const list = ApprovalList.parse(await (await api('GET', '/approvals?status=pending')).json());
  const approvalId = list.find((a) => a.run_id === runId)?.id;
  if (approvalId === undefined) throw new Error('no pending approval');
  return { runId, approvalId };
}

beforeAll(async () => {
  db = await createTestDatabase();
  for (const [group, login] of Object.entries(LOGINS)) {
    await db.pool.query(`CREATE ROLE ${login} LOGIN PASSWORD '${PASSWORD}' IN ROLE ${group}`);
  }
  world = await startMockWorld();
  stack = await startStack({
    databaseUrl: urlAs(LOGINS.relay_api),
    workerDatabaseUrl: urlAs(LOGINS.relay_worker),
    mockWorldUrl: world.url,
  });
  expect((await api('POST', '/workflows', WORKFLOW)).status).toBe(201);
  expect((await api('POST', `/workflows/${WORKFLOW_ID}/publish`)).status).toBe(200);
}, LOCK_WAIT_MS + 60_000);
afterAll(async () => {
  try {
    await stack?.stop();
  } finally {
    try {
      await world?.stop();
    } finally {
      // The logins are cluster-wide; drop them once the stack has disconnected.
      for (const login of Object.values(LOGINS)) {
        await db?.pool.query(`DROP ROLE IF EXISTS ${login}`);
      }
      await db?.drop();
    }
  }
}, STACK_STOP_MS + 20_000);

describe('api and worker as separate database roles', { timeout: 90_000 }, () => {
  it('REQ-218, REQ-219: an approved refund runs to the end with the api and worker each on its own role', async () => {
    const { runId, approvalId } = await parkedRun('ord_2002');
    expect((await api('POST', `/approvals/${approvalId}/approve`)).status).toBe(200);
    const done = await waitForRun(runId, 'succeeded');
    expect(done.steps.find((s) => s.node_id === 'issue_refund')?.status).toBe('succeeded');
    // The stack really is connected as the two logins, not as the owner.
    const users = await db?.pool.query<{ usename: string }>(
      `SELECT DISTINCT usename FROM pg_stat_activity WHERE datname = current_database() ORDER BY 1`,
    );
    expect(users?.rows.map((r) => r.usename)).toEqual(
      expect.arrayContaining([LOGINS.relay_api, LOGINS.relay_worker]),
    );
  });

  it('REQ-597: a full Prism login cannot read runs or steps and Relay can still complete a run', async () => {
    if (db === undefined) throw new Error('no database');
    await migratePrism({ databaseUrl: db.url });
    await expect(createPrismPool(db.url)).rejects.toThrow(/prism_gateway/);
    await db.pool.query(`ALTER ROLE prism_gateway LOGIN PASSWORD '${PASSWORD}'`);
    const loginUrl = urlAs('prism_gateway');
    const clients: pg.Client[] = [];
    try {
      const prism = await createPrismPool(loginUrl);
      const pooled = await prism.connect();
      try {
        expect(prism.options.max).toBe(PRISM_POOL_MAX);
        await expect(pooled.query('SELECT * FROM public.runs')).rejects.toMatchObject({
          code: '42501',
        });
        await expect(pooled.query('SELECT * FROM public.steps')).rejects.toMatchObject({
          code: '42501',
        });
        await expect(pooled.query('SELECT * FROM prism.keys')).resolves.toMatchObject({
          rowCount: 0,
        });

        for (let i = 1; i < PRISM_POOL_MAX; i += 1) {
          const client = new pg.Client({ connectionString: loginUrl });
          clients.push(client);
          await client.connect();
        }
        const extra = new pg.Client({ connectionString: loginUrl });
        clients.push(extra);
        await expect(extra.connect()).rejects.toMatchObject({ code: '53300' });

        const { runId, approvalId } = await parkedRun('ord_2001');
        expect((await api('POST', `/approvals/${approvalId}/approve`)).status).toBe(200);
        expect((await waitForRun(runId, 'succeeded')).status).toBe('succeeded');
      } finally {
        pooled.release();
        await prism.end();
      }
    } finally {
      await Promise.allSettled(clients.map((client) => client.end()));
      await db.pool.query('ALTER ROLE prism_gateway NOLOGIN PASSWORD NULL');
    }
  });

  it('REQ-218, REQ-219: reject and cancel, the api-side ends of a run, work on the api role', async () => {
    const rejected = await parkedRun('ord_2003');
    const res = await api('POST', `/approvals/${rejected.approvalId}/reject`);
    expect(res.status).toBe(200);
    expect((await waitForRun(rejected.runId, 'cancelled')).status).toBe('cancelled');

    const parked = await parkedRun('ord_2004');
    expect((await api('POST', `/runs/${parked.runId}/cancel`)).status).toBe(200);
    expect((await waitForRun(parked.runId, 'cancelled')).status).toBe('cancelled');
  });
});
