import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';

// Real processes and a real lease TTL: each test waits out at least one lease.
const DRILL_TIMEOUT_MS = 40_000;
import {
  insertQueuedRun,
  insertWorkflow,
  readJob,
  readRun,
} from '../../../../test/harness/builders.js';
import { createTestDatabase, type TestDatabase } from '../../../../test/harness/test-db.js';
import { isMsg, spawnWorker, type WorkerProcess } from '../../../../test/harness/worker-process.js';

const LEASE_MS = 2_000;
const HOLD_WORKER = './hold-worker.ts';

let db: TestDatabase;
const started: WorkerProcess[] = [];

function workerEnv(id: string, extra: Record<string, string> = {}): Record<string, string> {
  return {
    NODE_ENV: 'test',
    LOG_LEVEL: 'info',
    DATABASE_URL: db.url,
    WORKER_ID: id,
    WORKER_LEASE_MS: String(LEASE_MS),
    WORKER_HEARTBEAT_MS: '400',
    WORKER_POLL_MS: '100',
    AI_MODEL: 'alpha-small',
    AI_API_KEY: 'mock-key',
    ...extra,
  };
}

function start(id: string, extra?: Record<string, string>): WorkerProcess {
  const w = spawnWorker(HOLD_WORKER, workerEnv(id, extra));
  started.push(w);
  return w;
}

async function waitForJobs(
  runIds: readonly string[],
  state: string,
  timeoutMs: number,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const states = await Promise.all(runIds.map(async (id) => (await readJob(db.pool, id)).state));
    if (states.every((s) => s === state)) return;
    if (Date.now() > deadline) throw new Error(`jobs not ${state}: ${states.join(',')}`);
    await new Promise((r) => setTimeout(r, 100));
  }
}

beforeAll(async () => {
  db = await createTestDatabase();
});
afterEach(async () => {
  await Promise.all(started.splice(0).map((w) => w.kill()));
});
afterAll(async () => {
  await db.drop();
});

describe('kill -9 and reclaim', { timeout: DRILL_TIMEOUT_MS }, () => {
  it('REQ-007: a SIGKILLed worker lease expires and a new worker reclaims the run and finishes every queued run', async () => {
    const wf = await insertWorkflow(db.pool);
    const held = await insertQueuedRun(db.pool, { workflowId: wf, runAtOffsetMs: -1_000 });
    const queued = await Promise.all(
      [1, 2, 3, 4].map(() => insertQueuedRun(db.pool, { workflowId: wf })),
    );

    const a = start('worker-a', { HOLD_RUN_IDS: held });
    await a.waitFor(isMsg('holding run', { run_id: held }));

    // The heartbeat keeps a held run's lease alive past one TTL.
    await new Promise((r) => setTimeout(r, LEASE_MS * 1.5));
    const whileHeld = await readJob(db.pool, held);
    expect(whileHeld).toMatchObject({ state: 'leased', leaseOwner: 'worker-a', leaseLive: true });
    expect(whileHeld.leaseVersion).toBe(1);

    await a.kill();
    const killedAt = Date.now();

    const b = start('worker-b');
    const reclaim = await b.waitFor(isMsg('run claimed', { run_id: held }), LEASE_MS * 5);
    expect(reclaim).toMatchObject({ reclaimed: true, lease_version: 2 });
    // Loose bound: one TTL plus polling and process start (REQ-063 expects about TTL + poll).
    expect(Date.now() - killedAt).toBeLessThan(LEASE_MS + 5_000);

    await waitForJobs([held, ...queued], 'done', 15_000);
    expect(await readRun(db.pool, held)).toMatchObject({ status: 'running', reclaimCount: 1 });
    expect((await readJob(db.pool, held)).claims).toBe(2);
    for (const id of queued) {
      expect((await readJob(db.pool, id)).claims).toBe(1);
      expect((await readRun(db.pool, id)).reclaimCount).toBe(0);
    }
  });

  it('REQ-007: runs queued while no worker is up survive and are all claimed after a restart', async () => {
    const wf = await insertWorkflow(db.pool);
    const first = start('worker-c');
    await first.waitFor(isMsg('worker started'));
    await first.kill();

    const runs = await Promise.all(
      [1, 2, 3].map(() => insertQueuedRun(db.pool, { workflowId: wf })),
    );
    for (const id of runs) expect((await readJob(db.pool, id)).state).toBe('ready');

    start('worker-d');
    await waitForJobs(runs, 'done', 15_000);
  });
});
