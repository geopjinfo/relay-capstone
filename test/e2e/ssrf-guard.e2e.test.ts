import { readFileSync } from 'node:fs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ApprovalList, Run, TriggerResponse } from '@relay/contract';
import { LOCK_WAIT_MS, startMockWorld, type MockWorld } from '../harness/mock-world.js';
import { createTestDatabase, type TestDatabase } from '../harness/test-db.js';
import {
  startStack,
  STACK_STOP_MS,
  STACK_TOKEN,
  type InProcessStack,
} from './support/in-process-stack.js';

// The worker under RELAY_PROFILE=production, so the SSRF guard is on by default (REQ-268). The
// mock world is reached by the name MOCK_WORLD_URL gives, localhost:9210, and nothing else.
const REFUND: unknown = JSON.parse(
  readFileSync(new URL('../../examples/refund-approval/workflow.json', import.meta.url), 'utf8'),
);
const AUTH = { authorization: `Bearer ${STACK_TOKEN}` };

let db: TestDatabase | undefined;
let world: MockWorld | undefined;
let stack: InProcessStack | undefined;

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

async function trigger(workflowId: string, input: Record<string, unknown>): Promise<string> {
  const res = await api('POST', `/workflows/${workflowId}/trigger`, { input });
  expect(res.status).toBe(202);
  return TriggerResponse.parse(await res.json()).run_id;
}

/** A one-node workflow that POSTs to `url`. */
async function publishProbe(id: string, url: string): Promise<void> {
  const definition = {
    id,
    name: id,
    trigger: { type: 'manual' },
    entry: 'call',
    limits: { max_steps: 5, timeout_seconds: 60, max_ai_tokens: 0 },
    nodes: [
      { id: 'call', type: 'http_request', params: { method: 'POST', url, body: {} }, next: null },
    ],
  };
  expect((await api('POST', '/workflows', definition)).status).toBe(201);
  expect((await api('POST', `/workflows/${id}/publish`)).status).toBe(200);
}

beforeAll(async () => {
  db = await createTestDatabase();
  world = await startMockWorld();
  stack = await startStack({
    databaseUrl: db.url,
    mockWorldUrl: world.url,
    workerEnv: { RELAY_PROFILE: 'production' },
  });
  expect((await api('POST', '/workflows', REFUND)).status).toBe(201);
  expect((await api('POST', '/workflows/wf_refund_approval/publish')).status).toBe(200);
  await publishProbe('wf_probe_metadata', 'http://169.254.169.254/latest/meta-data/');
  // The mock world itself, by address instead of the allowlisted name.
  await publishProbe('wf_probe_loopback', `http://127.0.0.1:9210/chat/message`);
}, LOCK_WAIT_MS + 60_000);

afterAll(async () => {
  try {
    await stack?.stop();
  } finally {
    try {
      await world?.stop();
    } finally {
      await db?.drop();
    }
  }
}, STACK_STOP_MS + 20_000);

describe('SSRF guard under the production profile', { timeout: 90_000 }, () => {
  it('REQ-268: the refund example still reaches the mock world through the allowlist', async () => {
    const runId = await trigger('wf_refund_approval', {
      order_id: 'ord_2002',
      customer_email: 'arjun@example.com',
      reason: 'Cracked',
    });
    await waitForRun(runId, 'waiting_approval');
    const list = ApprovalList.parse(await (await api('GET', '/approvals?status=pending')).json());
    const approvalId = list.find((a) => a.run_id === runId)?.id;
    expect(approvalId).toBeDefined();
    expect((await api('POST', `/approvals/${String(approvalId)}/approve`)).status).toBe(200);
    const done = await waitForRun(runId, 'succeeded');
    expect(done.steps.find((s) => s.node_id === 'issue_refund')?.status).toBe('succeeded');
  });

  it('REQ-268: the metadata address and a loopback address off the allowlist fail the step with nothing sent', async () => {
    for (const wf of ['wf_probe_metadata', 'wf_probe_loopback']) {
      const run = await waitForRun(await trigger(wf, {}), 'failed');
      const step = run.steps.find((s) => s.node_id === 'call');
      expect(step?.error?.code, wf).toBe('destination_blocked');
      // A permanent failure: one attempt, no http_call record, since nothing went out.
      expect(step?.attempt, wf).toBe(1);
      expect(step?.attempts, wf).toEqual([]);
    }
  });
});
