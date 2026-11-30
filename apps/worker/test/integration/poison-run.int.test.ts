import { readFileSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';
import { pino } from 'pino';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  createDb,
  createPool,
  createRepositories,
  createUnitOfWork,
  type Repositories,
  type UnitOfWork,
} from '@relay/db';
import {
  loadCatalog,
  notifyExecutor,
  retryPolicy,
  type OutboundRequest,
  type WorkflowDefinition,
} from '@relay/engine';
import { newRunId, readJob } from '../../../../test/harness/builders.js';
import { createTestDatabase, type TestDatabase } from '../../../../test/harness/test-db.js';
import { startPollLoop } from '../../src/runner/poll-loop.js';
import { createLeaseService, type LeaseService } from '../../src/services/lease-service.js';
import { createStepService } from '../../src/services/step-service.js';

const catalog = loadCatalog(
  JSON.parse(
    readFileSync(new URL('../../../../pack/data/node_catalog.json', import.meta.url), 'utf8'),
  ),
);
const log = pino({ level: 'silent' });
// 1 ms backoff: the test watches the whole climb to the cap without waiting on it.
const fast = retryPolicy({ httpMaxRetries: 0, retryBaseMs: 1, retryCapMs: 1 });
const MAX_RECLAIMS = 3;

let db: TestDatabase;
let pool: { end(): Promise<void> };
let uow: UnitOfWork<Repositories>;
let leases: LeaseService;

beforeAll(async () => {
  db = await createTestDatabase();
  const p = createPool(
    {
      connectionString: db.url,
      max: 4,
      applicationName: 'relay-worker:test',
      statementTimeoutMs: 5_000,
      idleInTransactionTimeoutMs: 15_000,
    },
    { onIdleClientError: () => undefined },
  );
  pool = p;
  uow = createUnitOfWork(createDb(p), createRepositories);
  leases = createLeaseService(
    uow,
    { owner: 'w1', leaseMs: 30_000, heartbeatMs: 5_000, maxReclaims: MAX_RECLAIMS },
    { log },
  );
});
afterAll(async () => {
  await pool.end();
  await db.drop();
});

async function trigger(): Promise<string> {
  const def: WorkflowDefinition = {
    id: 'wf_poison',
    name: 'Poison run test',
    trigger: { type: 'manual' },
    entry: 'tell',
    limits: { max_steps: 10 },
    nodes: [{ id: 'tell', type: 'notify', params: { channel: 'chat', to: '#ops', message: 'hi' } }],
  };
  const runId = newRunId();
  await uow.transaction(async (r) => {
    await r.workflows.create(def);
    await r.workflows.publish(def.id, def);
    const created = await r.runs.createQueued({
      runId,
      workflowId: def.id,
      snapshot: def,
      workflowVersion: 1,
      triggerType: 'manual',
      input: {},
      traceId: 'a'.repeat(32),
      traceParent: null,
    });
    if (created.kind !== 'created') throw new Error(`trigger refused: ${created.kind}`);
    await r.jobs.enqueue(runId);
    return { ok: true };
  });
  return runId;
}

async function readRun(runId: string) {
  const res = await db.pool.query<{
    status: string;
    reclaim_count: number;
    error: { code: string; message: string } | null;
  }>('SELECT status, reclaim_count, error FROM runs WHERE id = $1', [runId]);
  return res.rows[0];
}

describe('poison run', () => {
  it('REQ-072: a run whose handler throws every time is released with backoff, re-sent with its key, and ends through the reclaim cap', async () => {
    const runId = await trigger();
    const sent: OutboundRequest[] = [];
    const steps = createStepService({
      uow,
      catalog,
      stepCeiling: 1_000,
      retry: fast,
      executors: {
        // A bug after the dispatching checkpoint: not an UpstreamError, so not a step failure.
        notify: notifyExecutor({
          mockWorldUrl: 'http://mock.test',
          client: {
            send(req) {
              sent.push(req);
              return Promise.reject(new TypeError('cannot read properties of undefined'));
            },
          },
        }),
      },
    });
    const loop = startPollLoop(
      { pollMs: 5, concurrency: 1, retry: fast },
      { leases, logger: log, runHandler: steps.runHandler },
    );
    for (let i = 0; i < 400 && (await readRun(runId))?.status !== 'failed'; i += 1) {
      await sleep(10);
    }
    await loop.stop();

    const run = await readRun(runId);
    expect(run).toMatchObject({
      status: 'failed',
      reclaim_count: MAX_RECLAIMS + 1,
      error: { code: 'max_reclaims_exceeded' },
    });
    expect(run?.error?.message).toMatch(
      /last error: internal_error: TypeError: cannot read properties of undefined$/,
    );
    // One send per claim before the cap, every one with the same key; the capped claim sends none.
    expect(sent.map((r) => r.idempotencyKey)).toEqual(
      Array.from({ length: MAX_RECLAIMS + 1 }, () => `${runId}:1`),
    );
    const step = await db.pool.query<{ status: string; attempt: number }>(
      'SELECT status, attempt FROM steps WHERE run_id = $1',
      [runId],
    );
    expect(step.rows).toEqual([{ status: 'failed', attempt: 1 }]);
    expect(await readJob(db.pool, runId)).toMatchObject({ state: 'done' });
  });

  it('REQ-072: one poison release bumps the count, writes last_error and delays the job', async () => {
    const runId = await trigger();
    const lease = await leases.claim();
    if (lease?.runId !== runId) throw new Error('claimed the wrong run');
    const released = await leases.releasePoisoned(lease, 'internal_error: boom', (n) => n * 5_000);
    expect(released).toEqual({ stepSeq: 1, stepOpen: false, reclaimCount: 1, delayMs: 5_000 });

    const job = await db.pool.query<{ state: string; last_error: string | null; due_ms: number }>(
      `SELECT state, last_error,
              (extract(epoch FROM run_at - now()) * 1000)::float8 AS due_ms
         FROM jobs WHERE run_id = $1`,
      [runId],
    );
    expect(job.rows[0]).toMatchObject({ state: 'ready', last_error: 'internal_error: boom' });
    expect(job.rows[0]?.due_ms).toBeGreaterThan(4_000);
    expect(await readRun(runId)).toMatchObject({ status: 'running', reclaim_count: 1 });
    // A second release under the same, now released, lease finds nothing to do.
    expect(await leases.releasePoisoned(lease, 'again', () => 0)).toBeNull();
    expect(await readRun(runId)).toMatchObject({ reclaim_count: 1 });
  });
});
