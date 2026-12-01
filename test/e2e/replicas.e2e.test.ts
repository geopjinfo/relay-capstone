import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ApprovalList, DecisionResponse, Run, TriggerResponse } from '@relay/contract';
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

// REQ-262 (D-402): two api replicas and three workers on one database, as behind a load
// balancer. Requests for one run land on different replicas on purpose: the trigger on one, the
// decision on the other, the reads on either. Every run must end once, every side effect must
// land once, and the work must spread across workers.
const APIS = 2;
const WORKERS = 3;
const RUNS = 12;
const WORKFLOW_ID = 'wf_replica_drill';
const TEST_TIMEOUT_MS = 120_000;
const AUTH = { authorization: `Bearer ${STACK_TOKEN}` };

// A gate, then two side effects whose payloads are unique per run, so duplication_check can
// tell a second delivery from another run's.
const WORKFLOW = {
  id: WORKFLOW_ID,
  name: 'Replica drill',
  description: 'An approval, then an email and a chat message, for the multi-replica drill.',
  trigger: { type: 'manual' },
  entry: 'gate',
  limits: { max_steps: 10, timeout_seconds: 600, max_ai_tokens: 0 },
  nodes: [
    {
      id: 'gate',
      type: 'approval',
      params: { message: 'Ship order {{trigger.body.order_id}}' },
      next: 'tell_customer',
    },
    {
      id: 'tell_customer',
      type: 'notify',
      params: {
        channel: 'email',
        to: '{{trigger.body.customer_email}}',
        subject: 'Order {{trigger.body.order_id}}',
        message: 'Order {{trigger.body.order_id}} is on its way.',
      },
      next: 'tell_team',
    },
    {
      id: 'tell_team',
      type: 'notify',
      params: { channel: 'chat', to: '#ops', message: 'Shipped {{trigger.body.order_id}}' },
      next: null,
    },
  ],
};

let db: TestDatabase | undefined;
let world: MockWorld | undefined;
let stack: InProcessStack | undefined;

function replica(i: number): string {
  const url = stack?.urls[i % APIS];
  if (url === undefined) throw new Error('stack not started');
  return url;
}

function api(i: number, method: string, path: string, body?: unknown): Promise<Response> {
  return fetch(`${replica(i)}${path}`, {
    method,
    headers: body === undefined ? AUTH : { ...AUTH, 'content-type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

async function readRun(i: number, runId: string): Promise<Run> {
  const res = await api(i, 'GET', `/runs/${runId}`);
  expect(res.status).toBe(200);
  return Run.parse(await res.json());
}

/** Polls alternate replicas until the run reaches `status`. */
async function waitForRun(runId: string, status: Run['status']): Promise<Run> {
  const deadline = Date.now() + 60_000;
  for (let i = 0; ; i += 1) {
    const run = await readRun(i, runId);
    if (run.status === status) return run;
    if (Date.now() > deadline) throw new Error(`run ${runId} is ${run.status}, not ${status}`);
    await new Promise((r) => setTimeout(r, 100));
  }
}

/** Sums one counter's samples, matching `labels`, from a Prometheus text page. */
function counter(page: string, name: string, labels: string): number {
  return page
    .split('\n')
    .filter((l) => l.startsWith(`${name}{`) && l.includes(labels))
    .reduce((sum, l) => sum + Number(l.slice(l.lastIndexOf(' ') + 1)), 0);
}

beforeAll(async () => {
  db = await createTestDatabase();
  world = await startMockWorld();
  stack = await startStack({
    databaseUrl: db.url,
    mockWorldUrl: world.url,
    apis: APIS,
    workers: WORKERS,
  });
  expect((await api(0, 'POST', '/workflows', WORKFLOW)).status).toBe(201);
  // Published on the other replica: neither keeps a copy of the definition.
  expect((await api(1, 'POST', `/workflows/${WORKFLOW_ID}/publish`)).status).toBe(200);
  await world.reset();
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

describe('two api replicas and three workers (REQ-262)', { timeout: TEST_TIMEOUT_MS }, () => {
  it('REQ-262: runs triggered on one replica and approved on the other each end once, every side effect lands once, and the work spreads across workers', async () => {
    // Triggered round-robin, as a load balancer would spread them.
    const runIds = await Promise.all(
      Array.from({ length: RUNS }, async (_, i) => {
        const order = `ord_r${String(i + 1).padStart(2, '0')}`;
        const res = await api(i, 'POST', `/workflows/${WORKFLOW_ID}/trigger`, {
          input: { order_id: order, customer_email: `${order}@example.com` },
        });
        expect(res.status).toBe(202);
        return TriggerResponse.parse(await res.json()).run_id;
      }),
    );
    for (const runId of runIds) await waitForRun(runId, 'waiting_approval');

    // Each run's gate is listed and decided on the replica that did not start it.
    const pending = ApprovalList.parse(
      await (await api(1, 'GET', '/approvals?status=pending')).json(),
    );
    await Promise.all(
      runIds.map(async (runId, i) => {
        const approval = pending.find((a) => a.run_id === runId);
        if (approval === undefined) throw new Error(`no pending approval for ${runId}`);
        const decided = await api(i + 1, 'POST', `/approvals/${approval.id}/approve`);
        expect(decided.status).toBe(200);
        expect(DecisionResponse.parse(await decided.json()).status).toBe('approved');
      }),
    );
    // A second decision, on the first replica, finds it already made.
    const again = await api(0, 'POST', `/approvals/${pending[0]?.id ?? ''}/approve`);
    expect(again.status).toBe(409);

    for (const runId of runIds) {
      const done = await waitForRun(runId, 'succeeded');
      expect(done.steps.map((s) => [s.node_id, s.status, s.attempt])).toEqual([
        ['gate', 'succeeded', 1],
        ['tell_customer', 'succeeded', 1],
        ['tell_team', 'succeeded', 1],
      ]);
    }

    // Exactly once at the receiver: one email and one chat message per run, all keyed.
    const check = await runDuplicationCheck(world?.url);
    expect(check.code, check.output).toBe(0);
    expect(check).toMatchObject({ executed: RUNS * 2, replayed: 0, keyless: false });

    // Each run ended on exactly one worker, and more than one worker took a share.
    const pages = await Promise.all(
      (stack?.workerMetricsUrls ?? []).map(async (u) => (await fetch(u)).text()),
    );
    expect(pages).toHaveLength(WORKERS);
    const ended = pages.map((p) => counter(p, 'relay_runs_ended_total', 'status="succeeded"'));
    expect(ended.reduce((a, b) => a + b, 0)).toBe(RUNS);
    expect(ended.filter((n) => n > 0).length).toBeGreaterThanOrEqual(2);
  });
});
