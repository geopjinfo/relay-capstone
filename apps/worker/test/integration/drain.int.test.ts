import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import {
  insertQueuedRun,
  insertWorkflow,
  readJob,
  readRun,
} from '../../../../test/harness/builders.js';
import { createTestDatabase, type TestDatabase } from '../../../../test/harness/test-db.js';
import { isMsg, spawnWorker, type WorkerProcess } from '../../../../test/harness/worker-process.js';

// Real processes; the lease is long so a reclaim would show up as a long wait.
const DRILL_TIMEOUT_MS = 40_000;
const LEASE_MS = 20_000;
const HOLD_WORKER = './hold-worker.ts';

let db: TestDatabase;
const started: WorkerProcess[] = [];

function start(id: string, extra: Record<string, string> = {}): WorkerProcess {
  const w = spawnWorker(HOLD_WORKER, {
    NODE_ENV: 'test',
    LOG_LEVEL: 'info',
    DATABASE_URL: db.url,
    WORKER_ID: id,
    WORKER_LEASE_MS: String(LEASE_MS),
    WORKER_HEARTBEAT_MS: '1000',
    WORKER_POLL_MS: '100',
    AI_MODEL: 'alpha-small',
    AI_API_KEY: 'mock-key',
    ...extra,
  });
  started.push(w);
  return w;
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

describe('graceful drain on SIGTERM', { timeout: DRILL_TIMEOUT_MS }, () => {
  it('REQ-066: at the deadline a held run is released due now, exits 0, and is claimed again with no lease wait and no reclaim', async () => {
    const wf = await insertWorkflow(db.pool);
    const runId = await insertQueuedRun(db.pool, { workflowId: wf });
    const a = start('worker-a', { HOLD_RUN_IDS: runId, WORKER_DRAIN_MS: '500' });
    await a.waitFor(isMsg('holding run', { run_id: runId }));

    const stoppedAt = Date.now();
    expect(await a.stop()).toBe(0);
    expect(Date.now() - stoppedAt).toBeLessThan(5_000);
    expect(a.lines.some(isMsg('run released on drain', { run_id: runId }))).toBe(true);
    expect(await readJob(db.pool, runId)).toMatchObject({ state: 'ready', leaseOwner: null });

    const b = start('worker-b');
    const claimedAt = Date.now();
    const claim = await b.waitFor(isMsg('run claimed', { run_id: runId }), 10_000);
    // Well under one lease TTL: the release made it due now.
    expect(Date.now() - claimedAt).toBeLessThan(LEASE_MS / 2);
    expect(claim).toMatchObject({ reclaimed: false });
    await b.waitFor(isMsg('run finished', { run_id: runId }));
    expect(await readRun(db.pool, runId)).toMatchObject({ reclaimCount: 0 });
  });

  it('REQ-066: a run that finishes before the deadline commits its checkpoint and nothing is released', async () => {
    const wf = await insertWorkflow(db.pool);
    const runId = await insertQueuedRun(db.pool, { workflowId: wf });
    const a = start('worker-c', {
      HOLD_RUN_IDS: runId,
      HOLD_FOR_MS: '800',
      WORKER_DRAIN_MS: '10000',
    });
    await a.waitFor(isMsg('holding run', { run_id: runId }));

    expect(await a.stop()).toBe(0);
    expect(a.lines.some(isMsg('run finished', { run_id: runId }))).toBe(true);
    expect(a.lines.some(isMsg('run released on drain'))).toBe(false);
    expect(await readJob(db.pool, runId)).toMatchObject({ state: 'done' });
  });
});
