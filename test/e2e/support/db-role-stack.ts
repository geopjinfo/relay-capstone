import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { afterAll, beforeAll, expect } from 'vitest';
import { ApprovalList, Run, TriggerResponse } from '@relay/contract';
import { LOCK_WAIT_MS, startMockWorld, type MockWorld } from '../../harness/mock-world.js';
import { createTestDatabase, type TestDatabase } from '../../harness/test-db.js';
import { startStack, STACK_STOP_MS, STACK_TOKEN, type InProcessStack } from './in-process-stack.js';

// The approval -> refund example with the api and the worker each logged in as its own role
// (REQ-218): a privilege either one is missing fails a step the run needs. The api's role sees
// only the workspace its transaction sets (REQ-219), so an api path that forgot to set it fails too.
const WORKFLOW: unknown = JSON.parse(
  readFileSync(new URL('../../../examples/refund-approval/workflow.json', import.meta.url), 'utf8'),
);
const WORKFLOW_ID = 'wf_refund_approval';
const AUTH = { authorization: `Bearer ${STACK_TOKEN}` };

export function useDbRoleStack() {
  const suffix = randomBytes(4).toString('hex');
  const logins = {
    relay_api: `relay_api_e2e_${suffix}`,
    relay_worker: `relay_worker_e2e_${suffix}`,
  };
  const password = randomBytes(12).toString('hex');

  let db: TestDatabase | undefined;
  let world: MockWorld | undefined;
  let stack: InProcessStack | undefined;

  function database(): TestDatabase {
    if (db === undefined) throw new Error('no database');
    return db;
  }

  function urlAs(login: string): string {
    const u = new URL(database().url);
    u.username = login;
    u.password = password;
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
    for (const [group, login] of Object.entries(logins)) {
      await db.pool.query(`CREATE ROLE ${login} LOGIN PASSWORD '${password}' IN ROLE ${group}`);
    }
    world = await startMockWorld();
    stack = await startStack({
      databaseUrl: urlAs(logins.relay_api),
      workerDatabaseUrl: urlAs(logins.relay_worker),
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
        for (const login of Object.values(logins)) {
          await db?.pool.query(`DROP ROLE IF EXISTS ${login}`);
        }
        await db?.drop();
      }
    }
  }, STACK_STOP_MS + 20_000);

  return { api, database, parkedRun, waitForRun, urlAs, password, logins };
}
