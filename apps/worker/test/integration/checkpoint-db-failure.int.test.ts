import { readFileSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';
import { pino } from 'pino';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  CommitFailedError,
  createDb,
  createPool,
  createRepositories,
  createUnitOfWork,
  type Repositories,
  type UnitOfWork,
} from '@relay/db';
import {
  DatabaseFailureError,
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
const fast = retryPolicy({ httpMaxRetries: 0, retryBaseMs: 1, retryCapMs: 1 });
// Long enough that a run finishing well inside it can only have been handed back early.
const LEASE_MS = 30_000;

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
    { owner: 'w1', leaseMs: LEASE_MS, heartbeatMs: 5_000, maxReclaims: 3 },
    { log },
  );
});
afterAll(async () => {
  await pool.end();
  await db.drop();
});

async function trigger(): Promise<string> {
  const def: WorkflowDefinition = {
    id: 'wf_checkpoint_db_failure',
    name: 'Checkpoint database failure test',
    trigger: { type: 'manual' },
    entry: 'tell',
    limits: { max_steps: 10 },
    nodes: [{ id: 'tell', type: 'notify', params: { channel: 'chat', to: '#ops', message: 'hi' } }],
  };
  const runId = newRunId();
  await uow.transaction(async (r) => {
    if ((await r.workflows.get(def.id)) === null) {
      await r.workflows.create(def);
      await r.workflows.publish(def.id, def);
    }
    const created = await r.runs.createQueued({
      runId,
      workflowId: def.id,
      snapshot: def,
      workflowVersion: 1,
      triggerType: 'manual',
      input: {},
      traceId: 'b'.repeat(32),
      traceParent: null,
    });
    if (created.kind !== 'created') throw new Error(`trigger refused: ${created.kind}`);
    await r.jobs.enqueue(runId);
    return { ok: true };
  });
  return runId;
}

async function readRun(runId: string) {
  const res = await db.pool.query<{ status: string; reclaim_count: number; error: unknown }>(
    'SELECT status, reclaim_count, error FROM runs WHERE id = $1',
    [runId],
  );
  return res.rows[0];
}

/**
 * The step service's unit of work, failing the first checkpoint after the send. `landed` runs
 * the real transaction first, like a COMMIT that reached the server before the connection died.
 */
function failingCheckpoint(landed: boolean) {
  // Re-armed by each send when `always`: every claim's result checkpoint then fails.
  const armed = { value: false };
  const wrapped: UnitOfWork<Repositories> = {
    async transaction(fn) {
      if (!armed.value) return uow.transaction(fn);
      armed.value = false;
      if (!landed)
        throw new DatabaseFailureError('database failure: Connection terminated unexpectedly');
      await uow.transaction(fn);
      throw new CommitFailedError(new Error('Connection terminated unexpectedly'));
    },
  };
  return { wrapped, armed };
}

async function runThrough(landed: boolean, always = false, until = 'succeeded') {
  const runId = await trigger();
  const sent: OutboundRequest[] = [];
  const { wrapped, armed } = failingCheckpoint(landed);
  const steps = createStepService({
    uow: wrapped,
    catalog,
    stepCeiling: 1_000,
    retry: fast,
    executors: {
      notify: notifyExecutor({
        mockWorldUrl: 'http://mock.test',
        client: {
          send(req) {
            // Only the first send arms the failure: the resumed run must checkpoint normally.
            if (sent.length === 0 || always) armed.value = true;
            sent.push(req);
            return Promise.resolve({
              status: 200,
              body: { delivered: true, notification_id: 'ntf_1' },
              replayed: false,
            });
          },
        },
      }),
    },
  });
  const started = Date.now();
  const loop = startPollLoop(
    { pollMs: 5, concurrency: 1, retry: fast },
    { leases, logger: log, runHandler: steps.runHandler },
  );
  for (let i = 0; i < 400 && (await readRun(runId))?.status !== until; i += 1) {
    await sleep(10);
  }
  const elapsedMs = Date.now() - started;
  await loop.stop();
  return { runId, sent, elapsedMs };
}

describe('checkpoint database failure', () => {
  it('REQ-646: a checkpoint that fails before it commits hands the lease back, and the run resumes with its key long before the lease ends', async () => {
    const { runId, sent, elapsedMs } = await runThrough(false);
    expect(await readRun(runId)).toMatchObject({ status: 'succeeded', reclaim_count: 1 });
    expect(elapsedMs).toBeLessThan(LEASE_MS / 3);
    // The open dispatching row is re-sent with the same key, so a keyed target sends once.
    expect(sent.map((r) => r.idempotencyKey)).toEqual([`${runId}:1`, `${runId}:1`]);
    // The resumed run's successful checkpoint cleared the release's last_error.
    const job = await db.pool.query<{ state: string; last_error: string | null }>(
      'SELECT state, last_error FROM jobs WHERE run_id = $1',
      [runId],
    );
    expect(job.rows[0]).toEqual({ state: 'done', last_error: null });
  });

  it('REQ-646: a failed COMMIT that landed and ended the run leaves the fence nothing to release', async () => {
    const { runId, sent } = await runThrough(true);
    expect(await readRun(runId)).toMatchObject({ status: 'succeeded', reclaim_count: 0 });
    expect(sent).toHaveLength(1);
    expect(await readJob(db.pool, runId)).toMatchObject({ state: 'done' });
  });

  it('REQ-646: a checkpoint that fails every time still ends through the reclaim cap, with the database error as the cause', async () => {
    const { runId, sent } = await runThrough(false, true, 'failed');
    const run = await readRun(runId);
    expect(run).toMatchObject({ status: 'failed', reclaim_count: 4 });
    // The cause comes from jobs.last_error as the hand-back wrote it.
    expect(run?.error).toMatchObject({ code: 'max_reclaims_exceeded' });
    expect(JSON.stringify(run?.error)).toMatch(
      /last error: database_failure: DatabaseFailureError: database failure: Connection terminated unexpectedly/,
    );
    // One send per claim before the cap, every one with the same key.
    expect(sent.map((r) => r.idempotencyKey)).toEqual(
      Array.from({ length: 4 }, () => `${runId}:1`),
    );
  });
});
