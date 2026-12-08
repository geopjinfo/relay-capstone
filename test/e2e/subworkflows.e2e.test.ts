import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ProductionRunResponse, TriggerResponse } from '@relay/contract';
import { runDuplicationCheck, startMockWorld, type MockWorld } from '../harness/mock-world.js';
import { createTestDatabase, type TestDatabase } from '../harness/test-db.js';
import { isMsg, spawnWorker, type WorkerProcess } from '../harness/worker-process.js';
import {
  startApiStack,
  startStack,
  STACK_STOP_MS,
  STACK_TOKEN,
  type ApiStack,
  type InProcessStack,
} from './support/in-process-stack.js';

type Run = ReturnType<typeof ProductionRunResponse.parse>;

// REQ-285 part two: a call_workflow step through the real api, the child-run router and the
// product worker. The child is the pack's expense seed: a small amount sends one email at once,
// a large one waits at its finance gate, which keeps the child running while the parent is
// cancelled.
const PRODUCTION = {
  RELAY_PROFILE: 'production',
  RELAY_EXT_CATALOG: 'true',
  RELAY_SUBWORKFLOWS: 'true',
};
const AUTH = { authorization: `Bearer ${STACK_TOKEN}` };
const PARENT = 'wf_calls_expense';
const TEST_TIMEOUT_MS = 120_000;

const PARENT_DEFINITION = {
  id: PARENT,
  name: 'Calls the expense workflow',
  trigger: { type: 'manual' },
  entry: 'call',
  limits: { max_steps: 10 },
  nodes: [
    {
      id: 'call',
      type: 'call_workflow',
      params: {
        workflow_id: 'wf_expense_approval',
        input: {
          amount_usd: '{{trigger.body.amount_usd}}',
          employee_email: 'dev1@example.com',
          description: 'desk',
        },
        timeout_seconds: 120,
      },
      next: 'done',
    },
    {
      id: 'done',
      type: 'notify',
      params: {
        channel: 'email',
        to: 'dev1@example.com',
        subject: 'Expense call ended',
        message: 'The child run {{nodes.call.output.run_id}} ended {{nodes.call.output.status}}.',
      },
      next: null,
    },
  ],
};

function client(base: () => string) {
  const api = (method: string, path: string, body?: unknown): Promise<Response> =>
    fetch(`${base()}${path}`, {
      method,
      headers: body === undefined ? AUTH : { ...AUTH, 'content-type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  // Production answers carry the run's links (REQ-285), so the graded schema would refuse them.
  const readRun = async (runId: string): Promise<Run> =>
    ProductionRunResponse.parse(await (await api('GET', `/runs/${runId}`)).json());
  return {
    api,
    readRun,
    async publishParent(): Promise<void> {
      expect((await api('POST', '/workflows', PARENT_DEFINITION)).status).toBe(201);
      expect((await api('POST', `/workflows/${PARENT}/publish`)).status).toBe(200);
    },
    async start(amount: number): Promise<string> {
      const res = await api('POST', `/workflows/${PARENT}/trigger`, {
        input: { amount_usd: amount },
      });
      expect(res.status).toBe(202);
      return TriggerResponse.parse(await res.json()).run_id;
    },
    async waitFor(runId: string, ok: (run: Run) => boolean, what: string): Promise<Run> {
      const deadline = Date.now() + 60_000;
      for (;;) {
        const run = await readRun(runId);
        if (ok(run)) return run;
        if (Date.now() > deadline) throw new Error(`run ${runId} is ${run.status}, not ${what}`);
        await new Promise((r) => setTimeout(r, 100));
      }
    },
    async callOutput(runId: string): Promise<unknown> {
      const step = (await readRun(runId)).steps.find((s) => s.node_id === 'call');
      // The full trace: a summary step has no output.
      return step !== undefined && 'output' in step ? step.output : undefined;
    },
  };
}

interface ChildRow {
  readonly id: string;
  readonly status: string;
  readonly call_depth: number;
}

async function childrenOf(db: TestDatabase | undefined, parentRunId: string): Promise<ChildRow[]> {
  if (db === undefined) throw new Error('no database');
  const res = await db.pool.query<ChildRow>(
    'SELECT id, status, call_depth FROM runs WHERE parent_run_id = $1 ORDER BY created_at',
    [parentRunId],
  );
  return res.rows;
}

describe('sub-workflows through the api and two workers (REQ-285)', () => {
  let db: TestDatabase | undefined;
  let world: MockWorld | undefined;
  let stack: InProcessStack | undefined;
  const c = client(() => {
    if (stack === undefined) throw new Error('stack not started');
    return stack.url;
  });

  beforeAll(async () => {
    db = await createTestDatabase();
    world = await startMockWorld();
    stack = await startStack({
      databaseUrl: db.url,
      mockWorldUrl: world.url,
      extensionCatalog: true,
      apiEnv: { ...PRODUCTION, RELAY_DEMO_TOKEN_DISABLED: 'false' },
      workerEnv: PRODUCTION,
      workers: 2,
    });
    await c.publishParent();
  }, TEST_TIMEOUT_MS);
  afterAll(async () => {
    await stack?.stop();
    await world?.stop();
    await db?.drop();
  }, STACK_STOP_MS + 10_000);

  it(
    "REQ-285: the parent waits for one child, then goes on with the child's result, and every email is sent once",
    async () => {
      const parent = await c.start(20);
      const run = await c.waitFor(parent, (r) => r.status === 'succeeded', 'succeeded');
      expect(run.status).toBe('succeeded');
      const children = await childrenOf(db, parent);
      expect(children.map((r) => [r.status, r.call_depth])).toEqual([['succeeded', 1]]);
      expect(await c.callOutput(parent)).toMatchObject({
        run_id: children[0]?.id,
        status: 'succeeded',
      });
      // The trace links both ways.
      expect(run.child_runs).toEqual([
        expect.objectContaining({ run_id: children[0]?.id, status: 'succeeded' }),
      ]);
      expect((await c.readRun(children[0]?.id ?? '')).parent_run).toEqual({
        run_id: parent,
        step_seq: 1,
      });
      const check = await runDuplicationCheck(world?.url);
      expect(check.code, check.output).toBe(0);
    },
    TEST_TIMEOUT_MS,
  );

  it(
    'REQ-285: cancelling the parent while its child waits at a gate cancels the child too',
    async () => {
      const parent = await c.start(5000);
      const deadline = Date.now() + 30_000;
      let child: { id: string; status: string } | undefined;
      while (child?.status !== 'waiting_approval') {
        [child] = await childrenOf(db, parent);
        if (Date.now() > deadline) throw new Error('the child never reached its gate');
        await new Promise((r) => setTimeout(r, 100));
      }
      expect((await c.api('POST', `/runs/${parent}/cancel`)).status).toBeLessThan(300);
      await c.waitFor(parent, (r) => r.status === 'cancelled', 'cancelled');
      const childId = child.id;
      const ended = await c.waitFor(childId, (r) => r.status === 'cancelled', 'cancelled');
      expect(ended.status).toBe('cancelled');
    },
    TEST_TIMEOUT_MS,
  );
});

describe('sub-workflows under kill -9 (REQ-285)', () => {
  const PRODUCT_WORKER = '../../apps/worker/src/main.ts';
  const CRASH_WORKER = './crash-after-call-worker.ts';
  let db: TestDatabase | undefined;
  let world: MockWorld | undefined;
  let stack: ApiStack | undefined;
  const running: WorkerProcess[] = [];
  const c = client(() => {
    if (stack === undefined) throw new Error('stack not started');
    return stack.url;
  });

  const spawn = (entry: string, id: string, args: readonly string[] = []): WorkerProcess => {
    const w = spawnWorker(
      entry,
      {
        NODE_ENV: 'test',
        LOG_LEVEL: 'info',
        DATABASE_URL: db?.url ?? '',
        WORKER_ID: id,
        WORKER_LEASE_MS: '4000',
        WORKER_HEARTBEAT_MS: '1000',
        WORKER_POLL_MS: '100',
        MOCK_WORLD_URL: world?.url ?? '',
        AI_MODEL: 'alpha-small',
        AI_API_KEY: 'mock-key',
        ...PRODUCTION,
      },
      args,
    );
    running.push(w);
    return w;
  };

  beforeAll(async () => {
    db = await createTestDatabase();
    world = await startMockWorld();
    stack = await startApiStack({
      databaseUrl: db.url,
      extensionCatalog: true,
      apiEnv: { ...PRODUCTION, RELAY_DEMO_TOKEN_DISABLED: 'false' },
    });
    await c.publishParent();
  }, TEST_TIMEOUT_MS);
  afterAll(async () => {
    await Promise.all(running.map((w) => w.kill()));
    await stack?.stop();
    await world?.stop();
    await db?.drop();
  }, STACK_STOP_MS + 10_000);

  it(
    "REQ-285: a worker killed right after the child's email still ends with one child, and each email sent once",
    async () => {
      const parent = await c.start(20);
      // The first side-effect call of the whole tree is the child's email.
      const crashed = spawn(CRASH_WORKER, 'subworkflow-crash', ['1']);
      await crashed.waitFor(isMsg('crashing after call'), 60_000);
      const crash = await crashed.ended();
      expect(crash.signal).toBe('SIGKILL');
      spawn(PRODUCT_WORKER, 'subworkflow-resume');
      const run = await c.waitFor(parent, (r) => r.status === 'succeeded', 'succeeded');
      expect(run.status).toBe('succeeded');
      const children = await childrenOf(db, parent);
      expect(children.map((r) => r.status)).toEqual(['succeeded']);
      const check = await runDuplicationCheck(world?.url);
      expect(check.code, check.output).toBe(0);
      // The duplication count the verification report records.
      process.stdout.write(`[drill] REQ-285 kill -9 in a child: ${check.output.trim()}\n`);
    },
    TEST_TIMEOUT_MS,
  );
});
