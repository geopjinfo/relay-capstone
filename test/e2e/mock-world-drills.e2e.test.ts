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
const RESTART_GAP_MS = 3_000;
const RESUME_SLACK_MS = 1_500;
// Above the sum of each test's own waits, so a slow run fails with the log tail.
const DRILL_TIMEOUT_MS = 180_000;

let db: TestDatabase;
let world: MockWorld;
let stopWorld: (() => Promise<void>) | undefined;
let slow: WorkflowDefinition;
let expense: WorkflowDefinition;
const started: WorkerProcess[] = [];

function workerEnv(id: string, extra: Record<string, string> = {}): Record<string, string> {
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
    ...extra,
  };
}

function startProduct(id: string, extra?: Record<string, string>): WorkerProcess {
  const w = spawnWorker(PRODUCT_WORKER, workerEnv(id, extra));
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
  it('REQ-009, REQ-055: a worker killed during pack_delay is replaced, the delay ends at its first resume_at, the run succeeds, and duplication_check exits 0', async () => {
    const runId = await trigger(PAY_201);
    const a = startProduct('worker-k1');
    await waitForStep(runId, 'pack_delay', 'waiting');
    const before = await delayTimes(runId);
    await a.kill();
    // Stay down long enough that a resume_at recomputed on restart would land seconds late.
    await new Promise((res) => setTimeout(res, RESTART_GAP_MS));

    const b = startProduct('worker-k2');
    // The delay parked the job with no lease (SAD 9c), so the kill costs no reclaim.
    const claim = await b.waitFor(isMsg('run claimed', { run_id: runId }), 30_000);
    expect(claim).toMatchObject({ reclaimed: false });
    await waitForRun(runId, 'succeeded', 45_000);

    const after = await delayTimes(runId);
    expect(after.resume_at).toEqual(before.resume_at);
    if (after.finished_at === null) throw new Error('pack_delay has no finished_at');
    // One 100 ms poll plus the claim and checkpoint; a recompute would be RESTART_GAP_MS late.
    expect(after.finished_at.getTime() - before.resume_at.getTime()).toBeLessThan(RESUME_SLACK_MS);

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

// The world answers injected failures before its ledger and idempotency cache
// (pack/scripts/mock_world.py _inject_failure), so they leave no ledger entry and no replay.
describe('flaky and down mock world drills', { timeout: DRILL_TIMEOUT_MS }, () => {
  // Retry correctness, not the D-012 budget: with 6 attempts a call at fail_rate 0.3 is
  // exhausted 0.3^6 = 0.07% of the time, which would make a 30-call drill fail about 2% of
  // runs. 11 attempts make that 2e-6 per call; short delays keep the drill fast (D-182).
  const FLAKY_RETRY = { HTTP_MAX_RETRIES: '10', RETRY_BASE_MS: '200', RETRY_CAP_MS: '2000' };

  it('REQ-012: at fail_rate 0.3 every run succeeds, each retried step keeps its key and attempt history, and duplication_check exits 0', async () => {
    await world.configure({ fail_rate: 0.3 });
    const runIds: string[] = [];
    for (const order of ['ord_2001', 'ord_2002', 'ord_2003']) {
      runIds.push(await trigger({ ...PAY_201, order_id: order }));
    }
    for (let i = 1; i <= 20; i += 1) {
      const body = {
        employee_email: `flaky${String(i)}@example.com`,
        amount_usd: 40,
        description: `Flaky lunch ${String(i)}`,
      };
      runIds.push(await trigger(body, expense, 'webhook'));
    }
    startProduct('worker-flaky', FLAKY_RETRY);
    await Promise.all(runIds.map((id) => waitForRun(id, 'succeeded', 120_000)));

    const steps = await db.pool.query<{
      run_id: string;
      step_seq: number;
      attempt: number;
      idempotency_key: string | null;
      attempts: readonly { status: number | null; errorCode?: string }[] | null;
    }>(
      `SELECT run_id, step_seq, attempt, idempotency_key, attempts FROM steps
        WHERE run_id = ANY($1) AND node_type IN ('notify', 'http_request')`,
      [runIds],
    );
    // 3 sends per fulfillment run, 1 per auto-approved expense.
    expect(steps.rows).toHaveLength(29);
    for (const row of steps.rows) {
      expect(row.idempotency_key).toBe(`${row.run_id}:${String(row.step_seq)}`);
      // One record per attempt: every earlier one is an injected 500, the last a 2xx.
      const records = row.attempts ?? [];
      expect(records).toHaveLength(row.attempt);
      for (const failed of records.slice(0, -1)) {
        expect(failed).toMatchObject({ status: 500, errorCode: 'upstream_http' });
      }
      expect(records.at(-1)?.status).toBeGreaterThanOrEqual(200);
      expect(records.at(-1)?.status).toBeLessThan(300);
    }
    // 0.7^29 = 3e-5 that nothing failed, so the drill really exercised the retries.
    const retried = steps.rows.reduce((n, r) => n + r.attempt - 1, 0);
    expect(retried).toBeGreaterThan(0);

    const check = await runDuplicationCheck(world.url);
    record(`fail_rate 0.3, 23 runs, ${String(retried)} retries`, check.output);
    expect(check.code, check.output).toBe(0);
    expect(check).toMatchObject({ keyless: false, executed: 29 });
  });

  it('REQ-012: a 20 s mode down outage is outlasted by the D-012 retry budget and the run succeeds', async () => {
    const OUTAGE_MS = 20_000;
    await world.configure({ mode: 'down' });
    const runId = await trigger(
      { employee_email: 'outage@example.com', amount_usd: 40, description: 'Outage lunch' },
      expense,
      'webhook',
    );
    // The product defaults: base 2 s, cap 30 s, HTTP_MAX_RETRIES 5, equal jitter (D-012).
    startProduct('worker-outage');
    const firstTry = await waitForAttempt(runId, 1);
    await new Promise((r) => setTimeout(r, Math.max(0, firstTry + OUTAGE_MS - Date.now())));
    await world.configure({ mode: 'ok' });
    await waitForRun(runId, 'succeeded', 60_000);
    const doneAt = Date.now();

    const step = await db.pool.query<{
      attempt: number;
      attempts: readonly { status: number | null; errorCode?: string }[];
    }>(`SELECT attempt, attempts FROM steps WHERE run_id = $1 AND node_type = 'notify'`, [runId]);
    const row = step.rows[0];
    if (row === undefined) throw new Error('no notify step');
    // Attempt 4 starts at most 2 + 4 + 8 = 14 s in, inside the outage, so only attempt 5 or 6
    // can succeed. Equal jitter's floor itself is pinned by the engine's retry tests.
    expect(row.attempt).toBeGreaterThanOrEqual(5);
    expect(row.attempts.slice(0, -1).every((a) => a.status === 503)).toBe(true);
    expect(row.attempts.at(-1)?.status).toBe(200);

    const check = await runDuplicationCheck(world.url);
    record(
      `mode down ${String(OUTAGE_MS / 1000)} s: attempts ${String(row.attempt)}, first try to success ${String(Math.round((doneAt - firstTry) / 100) / 10)} s`,
      check.output,
    );
    expect(check.code, check.output).toBe(0);
    expect(check).toMatchObject({ keyless: false, executed: 1 });
  });

  it('REQ-012: when the world stays down, exhausted retries end the run failed with the upstream error', async () => {
    await world.configure({ mode: 'down' });
    const runId = await trigger(
      { employee_email: 'down@example.com', amount_usd: 40, description: 'Down lunch' },
      expense,
      'webhook',
    );
    // 3 attempts with short delays; the exhaustion path, not the budget, is under test.
    startProduct('worker-down', {
      HTTP_MAX_RETRIES: '2',
      RETRY_BASE_MS: '100',
      RETRY_CAP_MS: '200',
    });
    await waitForRun(runId, 'failed', 30_000);

    const run = await db.pool.query<{ error: { code: string } | null }>(
      'SELECT error FROM runs WHERE id = $1',
      [runId],
    );
    expect(run.rows[0]?.error).toMatchObject({ code: 'upstream_http' });
    const step = await db.pool.query<{
      status: string;
      attempt: number;
      attempts: readonly { status: number | null; errorCode?: string }[];
    }>(`SELECT status, attempt, attempts FROM steps WHERE run_id = $1 AND node_type = 'notify'`, [
      runId,
    ]);
    expect(step.rows).toHaveLength(1);
    expect(step.rows[0]).toMatchObject({ status: 'failed', attempt: 3 });
    expect(step.rows[0]?.attempts).toEqual(
      Array.from({ length: 3 }, () => ({
        kind: 'http_call',
        status: 503,
        replayed: false,
        errorCode: 'upstream_http',
      })),
    );

    const check = await runDuplicationCheck(world.url);
    expect(check.code, check.output).toBe(0);
    expect(check).toMatchObject({ executed: 0, replayed: 0 });
  });
});

/** Resolves with the wall time at which the run's first send had been tried `n` times. */
async function waitForAttempt(runId: string, n: number): Promise<number> {
  // Same allowance as a first claim elsewhere in this file: a cold tsx start under load.
  const deadline = Date.now() + 30_000;
  for (;;) {
    const r = await db.pool.query<{ n: number }>(
      `SELECT coalesce(jsonb_array_length(attempts), 0)::int AS n FROM steps
        WHERE run_id = $1 AND node_type = 'notify'`,
      [runId],
    );
    if ((r.rows[0]?.n ?? 0) >= n) return Date.now();
    if (Date.now() > deadline) throw new Error(`${runId} never made attempt ${String(n)}`);
    await new Promise((res) => setTimeout(res, 50));
  }
}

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

/** REQ-055: the delay step's deadline and when it finished, both on the database clock. */
async function delayTimes(runId: string): Promise<{ resume_at: Date; finished_at: Date | null }> {
  const r = await db.pool.query<{ resume_at: Date | null; finished_at: Date | null }>(
    `SELECT resume_at, finished_at FROM steps WHERE run_id = $1 AND node_id = 'pack_delay'`,
    [runId],
  );
  const row = r.rows[0];
  if (row?.resume_at == null) throw new Error('pack_delay has no resume_at');
  return { resume_at: row.resume_at, finished_at: row.finished_at };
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
        workflowVersion: 1,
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
