import { readFileSync } from 'node:fs';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  createDb,
  createPool,
  createRepositories,
  createUnitOfWork,
  type TriggerType,
} from '@relay/db';
import { loadSeedWorkflows, type WorkflowDefinition } from '@relay/engine';
import { newRunId } from '../harness/builders.js';
import {
  LOCK_WAIT_MS,
  runDuplicationCheck,
  startMockWorld,
  type MockWorld,
} from '../harness/mock-world.js';
import { createTestDatabase, type TestDatabase } from '../harness/test-db.js';
import { isMsg, spawnWorker, type WorkerProcess } from '../harness/worker-process.js';

// The PLAYBOOK drills against the pack's mock world and the product worker. They share one
// file because wf_slow_fulfillment hardcodes port 9210, so they can't run side by side.
const PRODUCT_WORKER = '../../apps/worker/src/main.ts';
const CRASH_WORKER = './crash-after-call-worker.ts';
const SEEDS_URL = new URL('../../pack/data/seed_workflows.json', import.meta.url);
const PAY_201 = { order_id: 'ord_2003', customer_email: 'lena@example.com' };
// Short, so a reclaim after a crash costs seconds, with room for a slow event loop on a busy
// box; the 20 s delay is the pack's, unchanged.
const LEASE_MS = 5_000;
// Above the sum of each test's own waits, so a slow run fails with the log tail.
const DRILL_TIMEOUT_MS = 180_000;

let db: TestDatabase;
let world: MockWorld;
let stopWorld: (() => Promise<void>) | undefined;
let slow: WorkflowDefinition;
let expense: WorkflowDefinition;
const started: WorkerProcess[] = [];

function workerEnv(id: string): Record<string, string> {
  return {
    NODE_ENV: 'test',
    LOG_LEVEL: 'info',
    DATABASE_URL: db.url,
    WORKER_ID: id,
    WORKER_LEASE_MS: String(LEASE_MS),
    WORKER_HEARTBEAT_MS: '1000',
    WORKER_POLL_MS: '100',
    MOCK_WORLD_URL: world.url,
    AI_MODEL: 'alpha-small',
    AI_API_KEY: 'mock-key',
  };
}

function startProduct(id: string): WorkerProcess {
  const w = spawnWorker(PRODUCT_WORKER, workerEnv(id));
  started.push(w);
  return w;
}

beforeAll(async () => {
  db = await createTestDatabase();
  world = await startMockWorld();
  const running = world;
  stopWorld = () => running.stop();
  const seeds = loadSeedWorkflows(JSON.parse(readFileSync(SEEDS_URL, 'utf8')));
  const seed = (id: string): WorkflowDefinition => {
    const found = seeds.find((s) => s.id === id);
    if (found === undefined) throw new Error(`${id} missing from the pack`);
    return found;
  };
  slow = seed('wf_slow_fulfillment');
  expense = seed('wf_expense_approval');
}, LOCK_WAIT_MS + 60_000);
beforeEach(async () => {
  // Each drill starts clean, since duplication_check groups by action and payload, and a
  // crash worker counts every call it makes, so no earlier run may still be claimable.
  await world.reset();
  await db.pool.query(
    `UPDATE jobs SET state = 'done', lease_owner = NULL, lease_expires_at = NULL`,
  );
});
afterEach(async () => {
  await Promise.all(started.splice(0).map((w) => w.kill()));
});
afterAll(async () => {
  // Undefined when the start failed, so the real error is the one reported.
  await stopWorld?.();
  await db.drop();
});

describe('mock world drills on wf_slow_fulfillment', { timeout: DRILL_TIMEOUT_MS }, () => {
  it('REQ-009: a worker killed during pack_delay is replaced, the run succeeds, and duplication_check exits 0', async () => {
    const runId = await trigger(PAY_201);
    const a = startProduct('worker-k1');
    await waitForStep(runId, 'pack_delay', 'waiting');
    await a.kill();

    const b = startProduct('worker-k2');
    // The delay parked the job with no lease (SAD 9c), so the kill costs no reclaim.
    const claim = await b.waitFor(isMsg('run claimed', { run_id: runId }), 30_000);
    expect(claim).toMatchObject({ reclaimed: false });
    await waitForRun(runId, 'succeeded', 45_000);

    await expectSucceededOnce(runId, 0);
    const check = await runDuplicationCheck(world.url);
    record('kill -9 during pack_delay', check.output);
    expect(check.code, check.output).toBe(0);
    expect(check).toMatchObject({ keyless: false, executed: 3, replayed: 0 });
  });

  // N counts side-effect calls: 1 confirmation email (seq 1), 2 shipment (seq 3), 3 shipped email (seq 4).
  it.each([
    { n: 1, seq: 1, status: 200 },
    { n: 2, seq: 3, status: 201 },
    { n: 3, seq: 4, status: 200 },
  ])(
    'REQ-086: killed right after side effect $n landed, the next worker re-sends it with the same key and the receiver replays it',
    async ({ n, seq, status }) => {
      const runId = await trigger(PAY_201);
      const crash = spawnWorker(CRASH_WORKER, workerEnv(`worker-crash-${String(n)}`), [String(n)]);
      started.push(crash);
      const landed = await crash.waitFor(isMsg('crashing after call'), 60_000);
      expect(landed).toMatchObject({ call: n, key: `${runId}:${String(seq)}` });
      // It killed itself: no signal was sent from here.
      expect(await crash.ended()).toEqual({ code: null, signal: 'SIGKILL' });

      const open = await db.pool.query<{ step_seq: number; status: string }>(
        `SELECT step_seq, status FROM steps WHERE run_id = $1 AND status = 'dispatching'`,
        [runId],
      );
      expect(open.rows).toEqual([{ step_seq: seq, status: 'dispatching' }]);

      const b = startProduct(`worker-resume-${String(n)}`);
      const claim = await b.waitFor(
        isMsg('run claimed', { run_id: runId, reclaimed: true }),
        30_000,
      );
      expect(claim).toBeDefined();
      await waitForRun(runId, 'succeeded', 60_000);

      await expectSucceededOnce(runId, 1);
      const replayedStep = await db.pool.query<{ attempts: unknown }>(
        'SELECT attempts FROM steps WHERE run_id = $1 AND step_seq = $2',
        [runId, seq],
      );
      // The crashed send left no record; the re-send is the receiver's replay (REQ-051).
      expect(replayedStep.rows[0]?.attempts).toEqual([
        { kind: 'http_call', status, replayed: true },
      ]);
      const check = await runDuplicationCheck(world.url);
      record(`crash after call ${String(n)}`, check.output);
      expect(check.code, check.output).toBe(0);
      expect(check).toMatchObject({ keyless: false, executed: 3, replayed: 1 });
    },
  );

  it('REQ-104: two workers finish 20 queued runs, each succeeded exactly once, and duplication_check exits 0', async () => {
    // Fresh bodies per run, since the check groups by action and payload (REQ-104).
    const runIds: string[] = [];
    for (const order of ['ord_2001', 'ord_2002', 'ord_2003']) {
      runIds.push(await trigger({ ...PAY_201, order_id: order }));
    }
    for (let i = 1; i <= 17; i += 1) {
      const body = {
        employee_email: `dev${String(i)}@example.com`,
        amount_usd: 40,
        description: `Team lunch ${String(i)}`,
      };
      runIds.push(await trigger(body, expense, 'webhook'));
    }
    const workers = [startProduct('worker-p1'), startProduct('worker-p2')];
    await Promise.all(runIds.map((id) => waitForRun(id, 'succeeded', 90_000)));

    const runs = await db.pool.query<{ status: string; reclaim_count: number }>(
      'SELECT status, reclaim_count FROM runs WHERE id = ANY($1)',
      [runIds],
    );
    expect(runs.rows).toHaveLength(20);
    expect(runs.rows.every((r) => r.status === 'succeeded' && r.reclaim_count === 0)).toBe(true);
    // No step_seq skipped: each run's rows are 1..n (UNIQUE (run_id, step_seq) rules out two).
    const gaps = await db.pool.query<{ run_id: string }>(
      `SELECT run_id FROM steps WHERE run_id = ANY($1)
        GROUP BY run_id HAVING max(step_seq) <> count(*)`,
      [runIds],
    );
    expect(gaps.rows).toEqual([]);
    // Both workers took part, so this is two workers sharing the queue, not one doing it all.
    for (const w of workers) {
      expect(w.lines.filter(isMsg('run claimed')).length).toBeGreaterThan(0);
    }

    const check = await runDuplicationCheck(world.url);
    record('two workers, 20 runs', check.output);
    expect(check.code, check.output).toBe(0);
    // 3 per fulfillment run and 1 per auto-approved expense.
    expect(check).toMatchObject({ keyless: false, executed: 26, replayed: 0 });
  });
});

/** Prints the verifier's output, so the drill record (duplicates, replays) is in the test log. */
function record(drill: string, output: string): void {
  process.stdout.write(`\n[drill] ${drill}: duplication_check\n${output}\n`);
}

/** REQ-008: the run succeeded once, with one row per step_seq and none skipped. */
async function expectSucceededOnce(runId: string, reclaims: number): Promise<void> {
  const run = await db.pool.query<{ status: string; reclaim_count: number }>(
    'SELECT status, reclaim_count FROM runs WHERE id = $1',
    [runId],
  );
  expect(run.rows[0]).toEqual({ status: 'succeeded', reclaim_count: reclaims });
  const steps = await db.pool.query<{ step_seq: number; node_id: string; status: string }>(
    'SELECT step_seq, node_id, status FROM steps WHERE run_id = $1 ORDER BY step_seq',
    [runId],
  );
  expect(steps.rows).toEqual([
    { step_seq: 1, node_id: 'confirm', status: 'succeeded' },
    { step_seq: 2, node_id: 'pack_delay', status: 'succeeded' },
    { step_seq: 3, node_id: 'create_shipment', status: 'succeeded' },
    { step_seq: 4, node_id: 'shipped_notice', status: 'succeeded' },
  ]);
}

// A parked delay also ends a claim with a final checkpoint, so the end of a run is read here.
async function waitForRun(runId: string, status: string, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const r = await db.pool.query<{ status: string }>('SELECT status FROM runs WHERE id = $1', [
      runId,
    ]);
    if (r.rows[0]?.status === status) return;
    if (Date.now() > deadline) {
      throw new Error(`run ${runId} is ${r.rows[0]?.status ?? 'missing'}, not ${status}`);
    }
    await new Promise((res) => setTimeout(res, 200));
  }
}

async function waitForStep(runId: string, nodeId: string, status: string): Promise<void> {
  const deadline = Date.now() + 20_000;
  for (;;) {
    const r = await db.pool.query<{ n: number }>(
      'SELECT count(*)::int AS n FROM steps WHERE run_id = $1 AND node_id = $2 AND status = $3',
      [runId, nodeId, status],
    );
    if (r.rows[0]?.n === 1) return;
    if (Date.now() > deadline) throw new Error(`${nodeId} never reached ${status}`);
    await new Promise((res) => setTimeout(res, 100));
  }
}

/** Publishes a pack seed (wf_slow_fulfillment by default) and queues one run, as the api would. */
async function trigger(
  input: Record<string, unknown>,
  def: WorkflowDefinition = slow,
  triggerType: TriggerType = 'manual',
): Promise<string> {
  const pool = createPool(
    {
      connectionString: db.url,
      max: 2,
      applicationName: 'relay-test',
      statementTimeoutMs: 5_000,
      idleInTransactionTimeoutMs: 15_000,
    },
    { onIdleClientError: () => undefined },
  );
  const uow = createUnitOfWork(createDb(pool), createRepositories);
  const runId = newRunId();
  try {
    await uow.transaction(async (r) => {
      await r.workflows.insertPublishedIfAbsent(def);
      const created = await r.runs.createQueued({
        runId,
        workflowId: def.id,
        snapshot: def,
        triggerType,
        input,
        traceId: 'd'.repeat(32),
        traceParent: null,
      });
      if (created.kind !== 'created') throw new Error(`trigger refused: ${created.kind}`);
      await r.jobs.enqueue(runId);
      return { ok: true };
    });
  } finally {
    await pool.end();
  }
  return runId;
}
