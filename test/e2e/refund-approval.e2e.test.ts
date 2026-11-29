import { readFileSync } from 'node:fs';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { ApprovalList, DecisionResponse, Run, TriggerResponse, Workflow } from '@relay/contract';
import {
  LOCK_WAIT_MS,
  runDuplicationCheck,
  startMockWorld,
  type MockWorld,
} from '../harness/mock-world.js';
import { createTestDatabase, type TestDatabase } from '../harness/test-db.js';
import {
  startStack,
  STACK_STOP_MS,
  STACK_TOKEN,
  type InProcessStack,
} from './support/in-process-stack.js';

// The example approval -> refund workflow through the public api, the product worker and the
// pack's mock world: the one path where an order_action really lands, so the gate, the key and
// the receiver's ledger are all checked together.
const WORKFLOW: unknown = JSON.parse(
  readFileSync(new URL('../../examples/refund-approval/workflow.json', import.meta.url), 'utf8'),
);
const WORKFLOW_ID = 'wf_refund_approval';
const TEST_TIMEOUT_MS = 90_000;
const AUTH = { authorization: `Bearer ${STACK_TOKEN}` };

let db: TestDatabase | undefined;
let world: MockWorld | undefined;
let stack: InProcessStack | undefined;

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function field(value: unknown, key: string): unknown {
  return isRecord(value) ? value[key] : undefined;
}

function base(): string {
  if (stack === undefined) throw new Error('stack not started');
  return stack.url;
}
function worldUrl(): string {
  if (world === undefined) throw new Error('mock world not started');
  return world.url;
}

async function api(method: string, path: string, body?: unknown): Promise<Response> {
  return fetch(`${base()}${path}`, {
    method,
    headers: body === undefined ? AUTH : { ...AUTH, 'content-type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

async function readRun(runId: string): Promise<Run> {
  const res = await api('GET', `/runs/${runId}`);
  expect(res.status).toBe(200);
  return Run.parse(await res.json());
}

async function waitForRun(runId: string, status: Run['status']): Promise<Run> {
  const deadline = Date.now() + 30_000;
  for (;;) {
    const run = await readRun(runId);
    if (run.status === status) return run;
    if (Date.now() > deadline) throw new Error(`run ${runId} is ${run.status}, not ${status}`);
    await new Promise((r) => setTimeout(r, 100));
  }
}

async function startRun(input: Record<string, unknown>): Promise<string> {
  const res = await api('POST', `/workflows/${WORKFLOW_ID}/trigger`, { input });
  expect(res.status).toBe(202);
  return TriggerResponse.parse(await res.json()).run_id;
}

async function pendingApprovalFor(runId: string): Promise<string> {
  const res = await api('GET', '/approvals?status=pending');
  const found = ApprovalList.parse(await res.json()).find((a) => a.run_id === runId);
  if (found === undefined) throw new Error(`no pending approval for ${runId}`);
  return found.id;
}

async function orderStatus(id: string): Promise<unknown> {
  const res = await fetch(`${worldUrl()}/orders/${id}`);
  return field(await res.json(), 'status');
}

/** GET /admin/ledger (pack/scripts/mock_world.py): every side effect the world received. */
async function ledger(): Promise<unknown[]> {
  const res = await fetch(`${worldUrl()}/admin/ledger?since=0`);
  const entries = field(await res.json(), 'entries');
  if (!Array.isArray(entries)) throw new Error('ledger answered without entries');
  return entries.map((e: unknown) => e);
}

beforeAll(async () => {
  db = await createTestDatabase();
  world = await startMockWorld();
  stack = await startStack({ databaseUrl: db.url, mockWorldUrl: world.url });
  const created = await api('POST', '/workflows', WORKFLOW);
  expect(created.status).toBe(201);
  const published = await api('POST', `/workflows/${WORKFLOW_ID}/publish`);
  expect(published.status).toBe(200);
  // The example is gated before its one sensitive step, so publish's only notices are the
  // two limits it sets but the engine doesn't enforce yet (REQ-202).
  const warnings = Workflow.parse(await published.json()).warnings ?? [];
  expect(warnings.filter((w) => w.code !== 'limit_not_enforced')).toEqual([]);
}, LOCK_WAIT_MS + 60_000);
beforeEach(async () => {
  await world?.reset();
});
afterAll(async () => {
  // Each step runs even if an earlier one throws, so port 9210 is always freed.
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

describe('approval -> refund against the mock world', { timeout: TEST_TIMEOUT_MS }, () => {
  it('REQ-016, REQ-017, REQ-009: nothing reaches the world while parked; an approved refund lands once with {run_id}:{step_seq} and duplication_check exits 0', async () => {
    const runId = await startRun({
      order_id: 'ord_2002',
      customer_email: 'arjun@example.com',
      reason: 'Speaker arrived cracked',
    });
    const parked = await waitForRun(runId, 'waiting_approval');
    expect(parked.steps.map((s) => [s.node_id, s.status])).toEqual([['refund_gate', 'waiting']]);
    expect(await ledger()).toEqual([]);
    expect(await orderStatus('ord_2002')).toBe('delivered');

    const decided = await api('POST', `/approvals/${await pendingApprovalFor(runId)}/approve`);
    expect(decided.status).toBe(200);
    expect(DecisionResponse.parse(await decided.json()).status).toBe('approved');

    const done = await waitForRun(runId, 'succeeded');
    const refund = done.steps.find((s) => s.node_id === 'issue_refund');
    expect(refund).toMatchObject({ status: 'succeeded', attempt: 1 });
    expect(refund?.idempotency_key).toBe(`${runId}:${String(refund?.step_seq)}`);
    const reference = field(refund?.output, 'reference_id');
    expect(reference).toMatch(/^ref_/);
    expect(done.steps.find((s) => s.node_id === 'notify_customer')?.input).toMatchObject({
      to: 'arjun@example.com',
      message: `Your refund is on its way. Reference ${String(reference)}.`,
    });

    expect(await orderStatus('ord_2002')).toBe('refunded');
    const refunds = (await ledger()).filter((e) => field(e, 'action') === 'order.refund');
    expect(refunds).toHaveLength(1);
    expect(refunds[0]).toMatchObject({
      payload: { order_id: 'ord_2002' },
      idempotency_key: refund?.idempotency_key,
      replayed: false,
    });
    const check = await runDuplicationCheck(worldUrl());
    expect(check.code, check.output).toBe(0);
    expect(check).toMatchObject({ keyless: false, replayed: 0 });
  });

  it('REQ-016, REQ-017: a rejected refund ends the run cancelled and the order and ledger stay untouched', async () => {
    const runId = await startRun({
      order_id: 'ord_2003',
      customer_email: 'lena@example.com',
      reason: 'Changed my mind after assembly',
    });
    await waitForRun(runId, 'waiting_approval');

    const decided = await api('POST', `/approvals/${await pendingApprovalFor(runId)}/reject`);
    expect(decided.status).toBe(200);
    expect(DecisionResponse.parse(await decided.json())).toMatchObject({
      status: 'rejected',
      run_status: 'cancelled',
    });

    const run = await readRun(runId);
    expect(run.status).toBe('cancelled');
    expect(run.steps.map((s) => s.node_id)).toEqual(['refund_gate']);
    // Give a worker that wrongly resumed the run time to reach the world.
    await new Promise((r) => setTimeout(r, 1_000));
    expect(await ledger()).toEqual([]);
    expect(await orderStatus('ord_2003')).toBe('processing');
  });
});
