import { createServer, type IncomingMessage, type Server } from 'node:http';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, createRepositories, createUnitOfWork } from '@relay/db';
import type { WorkflowDefinition } from '@relay/engine';
import {
  insertQueuedRun,
  insertWorkflow,
  newRunId,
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
    // Due now, not after a lease TTL.
    const due = await db.pool.query<{ due: boolean }>(
      'SELECT run_at <= now() AS due FROM jobs WHERE run_id = $1',
      [runId],
    );
    expect(due.rows[0]?.due).toBe(true);

    const b = start('worker-b');
    const claim = await b.waitFor(isMsg('run claimed', { run_id: runId }), 10_000);
    expect(claim).toMatchObject({ reclaimed: false });
    await b.waitFor(isMsg('run finished', { run_id: runId }));
    expect(await readRun(db.pool, runId)).toMatchObject({ reclaimCount: 0 });
  });

  it('REQ-066: a run that finishes before the deadline commits its checkpoint and nothing is released', async () => {
    const wf = await insertWorkflow(db.pool);
    const runId = await insertQueuedRun(db.pool, { workflowId: wf });
    const a = start('worker-c', {
      HOLD_RUN_IDS: runId,
      HOLD_FOR_MS: '2000',
      WORKER_DRAIN_MS: '10000',
    });
    await a.waitFor(isMsg('holding run', { run_id: runId }));

    expect(await a.stop()).toBe(0);
    const signalAt = a.lines.findIndex(isMsg('shutdown signal, draining'));
    const finishedAt = a.lines.findIndex(isMsg('run finished', { run_id: runId }));
    // The run finished during the drain wait, not before the signal.
    expect(signalAt).toBeGreaterThanOrEqual(0);
    expect(finishedAt).toBeGreaterThan(signalAt);
    expect(a.lines.some(isMsg('run released on drain'))).toBe(false);
    expect(await readJob(db.pool, runId)).toMatchObject({ state: 'done' });
  });

  it('REQ-066: the product worker drains a side effect mid-call, and the next worker re-sends it with the same key', async () => {
    // A receiver that never answers the first send and answers the re-send at once.
    const keys: string[] = [];
    let first: (() => void) | undefined;
    const server: Server = createServer((req: IncomingMessage, res) => {
      keys.push(String(req.headers['idempotency-key']));
      req.resume();
      if (keys.length === 1) {
        first = () => res.destroy();
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ delivered: true, notification_id: 'n_1' }));
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const address = server.address();
    if (address === null || typeof address === 'string') throw new Error('no port');
    const world = `http://127.0.0.1:${String(address.port)}`;

    // Closed in finally, so a failed assertion doesn't leave the listener and held socket open.
    try {
      await drainMidCall(world, keys);
    } finally {
      first?.();
      await new Promise<void>((r) =>
        server.close(() => {
          r();
        }),
      );
    }
  });
});

async function drainMidCall(world: string, keys: readonly string[]): Promise<void> {
  const runId = await triggerNotifyRun();
  const env = { MOCK_WORLD_URL: world, WORKER_DRAIN_MS: '500', HTTP_TIMEOUT_MS: '30000' };
  const a = startProduct('worker-e', env);
  await waitUntil(() => keys.length === 1);
  expect(await a.stop()).toBe(0);
  expect(await readJob(db.pool, runId)).toMatchObject({ state: 'ready', leaseOwner: null });
  const open = await db.pool.query<{ status: string; idempotency_key: string }>(
    'SELECT status, idempotency_key FROM steps WHERE run_id = $1',
    [runId],
  );
  expect(open.rows).toEqual([{ status: 'dispatching', idempotency_key: `${runId}:1` }]);

  const b = startProduct('worker-f', env);
  await b.waitFor(isMsg('run checkpointed final', { run_id: runId }), 15_000);
  expect(keys).toEqual([`${runId}:1`, `${runId}:1`]);
  const run = await db.pool.query<{
    status: string;
    steps_executed: number;
    reclaim_count: number;
  }>('SELECT status, steps_executed, reclaim_count FROM runs WHERE id = $1', [runId]);
  expect(run.rows[0]).toEqual({ status: 'succeeded', steps_executed: 1, reclaim_count: 0 });
}

const PRODUCT_WORKER = '../../apps/worker/src/main.ts';

function startProduct(id: string, extra: Record<string, string>): WorkerProcess {
  const w = spawnWorker(PRODUCT_WORKER, {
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

async function waitUntil(check: () => boolean, timeoutMs = 15_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline) throw new Error('condition not met in time');
    await new Promise((r) => setTimeout(r, 50));
  }
}

/** A published one-notify workflow and a queued run of it, as the api would create them. */
async function triggerNotifyRun(): Promise<string> {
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
  const def: WorkflowDefinition = {
    id: 'wf_drain_notify',
    name: 'Drain test',
    trigger: { type: 'manual' },
    entry: 'tell',
    limits: { max_steps: 5 },
    nodes: [{ id: 'tell', type: 'notify', params: { channel: 'chat', to: '#ops', message: 'hi' } }],
  };
  const runId = newRunId();
  try {
    await uow.transaction(async (r) => {
      await r.workflows.insertPublishedIfAbsent(def);
      const created = await r.runs.createQueued({
        runId,
        workflowId: def.id,
        snapshot: def,
        workflowVersion: 1,
        triggerType: 'manual',
        input: {},
        traceId: 'c'.repeat(32),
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
