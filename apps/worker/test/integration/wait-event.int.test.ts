import { readFileSync } from 'node:fs';
import { pino } from 'pino';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  createDb,
  createPool,
  createRepositories,
  createUnitOfWork,
  type Repositories,
  type UnitOfWork,
} from '@relay/db';
import {
  conditionExecutor,
  extensionStepFeatures,
  loadCatalogs,
  retryPolicy,
  validateDefinition,
  waitEventExecutor,
  type WorkflowDefinition,
  type NodeDef,
} from '@relay/engine';
import { newRunId } from '../../../../test/harness/builders.js';
import { createTestDatabase, type TestDatabase } from '../../../../test/harness/test-db.js';
import type { RunHandlerContext } from '../../src/services/run-handler.js';
import { createLeaseService, type LeaseService } from '../../src/services/lease-service.js';
import { createStepService } from '../../src/services/step-service.js';

const catalogs = loadCatalogs(
  JSON.parse(
    readFileSync(new URL('../../../../pack/data/node_catalog.json', import.meta.url), 'utf8'),
  ),
  { extension: true },
);
const log = pino({ level: 'silent' });

let db: TestDatabase;
let pool: { end(): Promise<void> };
let uow: UnitOfWork<Repositories>;
let leases: LeaseService;
// Built before this extension node existed: declares no extension step feature (D-1193).
let plain: LeaseService;
let seq = 0;

const ctx = (): RunHandlerContext => ({
  signal: new AbortController().signal,
  log,
  exclusive: (fn) => fn(),
});

const service = () =>
  createStepService({
    enforceLimits: false,
    uow,
    catalog: catalogs.pack,
    extension: catalogs.extension,
    stepCeiling: 1_000,
    // Retries on, so a timeout that failed once and stopped shows it is never retried.
    retry: retryPolicy({ httpMaxRetries: 3, retryBaseMs: 2_000, retryCapMs: 30_000 }),
    random: () => 0.5,
    executors: { condition: conditionExecutor, wait_event: waitEventExecutor },
  });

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
    {
      owner: 'w1',
      leaseMs: 30_000,
      heartbeatMs: 5_000,
      maxReclaims: 10,
      features: extensionStepFeatures(catalogs.extension?.nodeTypes ?? []),
    },
    { log },
  );
  plain = createLeaseService(
    uow,
    { owner: 'w0', leaseMs: 30_000, heartbeatMs: 5_000, maxReclaims: 10 },
    { log },
  );
});
beforeEach(async () => {
  await db.pool.query(
    `UPDATE jobs SET state = 'done', lease_owner = NULL, lease_expires_at = NULL`,
  );
});
afterAll(async () => {
  await pool.end();
  await db.drop();
});

function waitNode(params: Record<string, unknown>, next: string | null): NodeDef {
  return {
    id: 'wait',
    type: 'wait_event',
    params: {
      event: 'customer.reply',
      key: '{{trigger.body.order_id}}',
      timeout_seconds: 3600,
      ...params,
    },
    next,
  };
}

function definition(nodes: readonly NodeDef[]): WorkflowDefinition {
  seq += 1;
  return {
    id: `wf_wait_${String(seq)}`,
    name: 'Wait test',
    trigger: { type: 'manual' },
    entry: nodes[0]?.id ?? 'wait',
    limits: { max_steps: 10 },
    nodes: [...nodes],
  };
}

const checkPhoto: NodeDef = {
  id: 'check',
  type: 'condition',
  params: { left: '{{nodes.wait.output.payload.photo}}', op: 'equals', right: 'yes' },
  on_true: null,
  on_false: null,
};

async function start(def: WorkflowDefinition, input: Record<string, unknown>): Promise<string> {
  const checked = validateDefinition(def, catalogs.pack, { extension: catalogs.extension });
  if (!checked.ok) throw new Error(`invalid test definition: ${JSON.stringify(checked.errors)}`);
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
      input,
      traceId: 'a'.repeat(32),
      traceParent: null,
    });
    if (created.kind !== 'created') throw new Error(`trigger refused: ${created.kind}`);
    await r.jobs.enqueue(runId);
    return { ok: true };
  });
  return runId;
}

/** Claims the run's job, which must be the only due one, and drives it until it parks or ends. */
async function drive(runId: string): Promise<void> {
  const lease = await leases.claim();
  if (lease?.runId !== runId) throw new Error(`claimed ${String(lease?.runId)}, wanted ${runId}`);
  await service().runHandler(lease, ctx());
}

/** What an event sender does, in the api's lock order: job row, then the waitpoint, then wake. */
async function deliver(runId: string, event: string, key: string, payload: unknown) {
  return uow.transaction(async (r) => {
    await r.jobs.lockForUpdate(runId);
    const received = await r.waitpoints.receiveForRun(runId, event, key, payload);
    if (received !== null && !(await r.jobs.makeDueNow(runId))) throw new Error('job not ready');
    return { ok: true, received };
  });
}

/** Moves the run's deadline and its job's due time into the past, as if the timeout ran out. */
async function expire(runId: string): Promise<void> {
  await db.pool.query(
    `UPDATE waitpoints SET deadline_at = now() - interval '1 second' WHERE run_id = $1`,
    [runId],
  );
  await db.pool.query(
    `UPDATE jobs SET run_at = now() - interval '1 second' WHERE run_id = $1 AND state = 'ready'`,
    [runId],
  );
}

async function state(runId: string) {
  const run = await db.pool.query<{
    status: string;
    steps_executed: number;
    error: { code: string; message: string } | null;
  }>('SELECT status, steps_executed, error FROM runs WHERE id = $1', [runId]);
  const steps = await db.pool.query<{ node_id: string; status: string; output: unknown }>(
    'SELECT node_id, status, output FROM steps WHERE run_id = $1 ORDER BY step_seq',
    [runId],
  );
  const wp = await db.pool.query<{
    status: string;
    event_name: string;
    match_key: string;
    node_id: string;
    step_seq: number;
    payload: unknown;
    deadline_at: Date;
  }>('SELECT * FROM waitpoints WHERE run_id = $1 ORDER BY step_seq', [runId]);
  const job = await db.pool.query<{ state: string; run_at: Date }>(
    'SELECT state, run_at FROM jobs WHERE run_id = $1',
    [runId],
  );
  return { run: run.rows[0], steps: steps.rows, waitpoints: wp.rows, job: job.rows[0] };
}

describe('wait_event step in the worker', () => {
  it('REQ-284: only a worker declaring wait_event_step claims a run that holds a wait_event step', async () => {
    const runId = await start(definition([waitNode({}, null)]), { order_id: 'ord_features' });
    const required = await db.pool.query<{ required_features: string[] }>(
      'SELECT required_features FROM runs WHERE id = $1',
      [runId],
    );
    expect(required.rows[0]?.required_features).toEqual(['wait_event_step']);
    expect(await plain.claim()).toBeNull();
    expect((await leases.claim())?.runId).toBe(runId);
  });

  it('REQ-284: parks with a pending waitpoint bound to its step, the run stays running and the job is due at the deadline', async () => {
    const runId = await start(definition([waitNode({}, 'check'), checkPhoto]), {
      order_id: 'ord_1',
    });
    await drive(runId);
    const s = await state(runId);
    expect(s.run?.status).toBe('running');
    expect(s.run?.steps_executed).toBe(1);
    expect(s.steps.map((r) => [r.node_id, r.status])).toEqual([['wait', 'waiting']]);
    expect(s.waitpoints).toHaveLength(1);
    expect(s.waitpoints[0]).toMatchObject({
      status: 'pending',
      event_name: 'customer.reply',
      match_key: 'ord_1',
      node_id: 'wait',
      step_seq: 1,
      payload: null,
    });
    // Due exactly at the deadline, so the job never wakes before the waitpoint can time out.
    expect(s.job?.state).toBe('ready');
    expect(s.job?.run_at.getTime()).toBe(s.waitpoints[0]?.deadline_at.getTime());
    const msAhead = (s.waitpoints[0]?.deadline_at.getTime() ?? 0) - Date.now();
    expect(msAhead).toBeGreaterThan(3_500_000);
  });

  it('REQ-284: a matching event resumes the run with its payload as the step output', async () => {
    const runId = await start(definition([waitNode({}, 'check'), checkPhoto]), {
      order_id: 'ord_2',
    });
    await drive(runId);
    expect((await deliver(runId, 'customer.reply', 'ord_1', {})).received).toBeNull();
    expect((await deliver(runId, 'customer.other', 'ord_2', {})).received).toBeNull();
    const ok = await deliver(runId, 'customer.reply', 'ord_2', { photo: 'yes' });
    expect(ok.received?.status).toBe('received');
    // A second delivery finds nothing pending.
    expect((await deliver(runId, 'customer.reply', 'ord_2', { photo: 'no' })).received).toBeNull();
    await drive(runId);
    const s = await state(runId);
    expect(s.run?.status).toBe('succeeded');
    expect(s.run?.steps_executed).toBe(2);
    expect(s.steps.map((r) => [r.node_id, r.status])).toEqual([
      ['wait', 'succeeded'],
      ['check', 'succeeded'],
    ]);
    expect(s.steps[0]?.output).toMatchObject({
      received: true,
      event: 'customer.reply',
      key: 'ord_2',
      payload: { photo: 'yes' },
    });
    expect(s.steps[1]?.output).toMatchObject({ result: true });
    expect(s.waitpoints[0]?.payload).toEqual({ photo: 'yes' });
  });

  it('REQ-284: a timeout fails the run with wait_timed_out by default', async () => {
    const runId = await start(definition([waitNode({}, 'check'), checkPhoto]), {
      order_id: 'ord_3',
    });
    await drive(runId);
    await expire(runId);
    await drive(runId);
    const s = await state(runId);
    expect(s.run?.status).toBe('failed');
    expect(s.run?.error?.code).toBe('wait_timed_out');
    expect(s.steps.map((r) => r.status)).toEqual(['failed']);
    expect(s.waitpoints[0]?.status).toBe('timed_out');
    expect(s.job?.state).toBe('done');
    const attempts = await db.pool.query<{ attempt: number }>(
      'SELECT attempt FROM steps WHERE run_id = $1',
      [runId],
    );
    expect(attempts.rows).toEqual([{ attempt: 1 }]);
  });

  it('REQ-284: with on_timeout continue, a timeout outputs received false and the run goes on', async () => {
    const branch: NodeDef = {
      id: 'check',
      type: 'condition',
      params: { left: '{{nodes.wait.output.received}}', op: 'equals', right: 'true' },
      on_true: null,
      on_false: null,
    };
    const runId = await start(definition([waitNode({ on_timeout: 'continue' }, 'check'), branch]), {
      order_id: 'ord_4',
    });
    await drive(runId);
    await expire(runId);
    await drive(runId);
    const s = await state(runId);
    expect(s.run?.status).toBe('succeeded');
    expect(s.steps[0]?.output).toEqual({
      received: false,
      event: 'customer.reply',
      key: 'ord_4',
      payload: null,
      received_at: null,
    });
    expect(s.steps[1]?.output).toMatchObject({ result: false });
  });

  it('REQ-284: an event after the deadline is refused even before the worker settles, so the timeout wins', async () => {
    const runId = await start(definition([waitNode({}, null)]), { order_id: 'ord_5' });
    await drive(runId);
    await expire(runId);
    expect((await deliver(runId, 'customer.reply', 'ord_5', { late: true })).received).toBeNull();
    await drive(runId);
    const s = await state(runId);
    expect(s.run?.error?.code).toBe('wait_timed_out');
    expect(s.waitpoints[0]).toMatchObject({ status: 'timed_out', payload: null });
  });

  it('REQ-284: a job made due early parks again until the deadline and changes nothing else', async () => {
    const runId = await start(definition([waitNode({}, null)]), { order_id: 'ord_6' });
    await drive(runId);
    const before = await state(runId);
    await db.pool.query(`UPDATE jobs SET run_at = now() WHERE run_id = $1`, [runId]);
    await drive(runId);
    const after = await state(runId);
    expect(after.run?.status).toBe('running');
    expect(after.run?.steps_executed).toBe(1);
    expect(after.steps.map((r) => r.status)).toEqual(['waiting']);
    expect(after.waitpoints[0]?.status).toBe('pending');
    expect(after.job?.state).toBe('ready');
    // Never before the deadline; the remaining time is rounded up to whole milliseconds.
    const lag =
      (after.job?.run_at.getTime() ?? 0) - (before.waitpoints[0]?.deadline_at.getTime() ?? 0);
    expect(lag).toBeGreaterThanOrEqual(0);
    expect(lag).toBeLessThanOrEqual(1);
  });

  it('REQ-284: a worker that settles the timeout and dies before its result is replaced by one that ends the same way', async () => {
    const runId = await start(definition([waitNode({}, null)]), { order_id: 'ord_7' });
    await drive(runId);
    await expire(runId);
    const lease = await leases.claim();
    if (lease?.runId !== runId) throw new Error('claimed the wrong run');
    // The settle commits, then the process is gone: no result checkpoint, the lease lapses.
    await uow.transaction(async (r) => {
      await r.jobs.fence(lease);
      await r.waitpoints.settle(lease, 1);
      return { ok: true };
    });
    await db.pool.query(
      `UPDATE jobs SET lease_expires_at = now() - interval '1 second' WHERE run_id = $1`,
      [runId],
    );
    expect((await deliver(runId, 'customer.reply', 'ord_7', {})).received).toBeNull();
    await drive(runId);
    const s = await state(runId);
    expect(s.run?.error?.code).toBe('wait_timed_out');
    expect(s.run?.steps_executed).toBe(1);
    expect(s.waitpoints[0]?.status).toBe('timed_out');
  });

  it('REQ-284: a cancel flagged while the job was leased ends the run at the resume and closes the waitpoint', async () => {
    const runId = await start(definition([waitNode({}, null)]), { order_id: 'ord_8' });
    await drive(runId);
    await db.pool.query(`UPDATE runs SET cancel_requested_at = now() WHERE id = $1`, [runId]);
    await db.pool.query(`UPDATE jobs SET run_at = now() WHERE run_id = $1`, [runId]);
    await drive(runId);
    const s = await state(runId);
    expect(s.run?.status).toBe('cancelled');
    expect(s.steps.map((r) => r.status)).toEqual(['cancelled']);
    expect(s.waitpoints[0]?.status).toBe('closed');
    expect((await deliver(runId, 'customer.reply', 'ord_8', {})).received).toBeNull();
  });

  it('REQ-284: a cancel flagged during the lease that would park ends the run and opens no waitpoint', async () => {
    const runId = await start(definition([waitNode({}, null)]), { order_id: 'ord_10' });
    const lease = await leases.claim();
    if (lease?.runId !== runId) throw new Error('claimed the wrong run');
    // The flag lands while the step runs, so the park checkpoint is the one that reads it.
    const flagging = createStepService({
      enforceLimits: false,
      uow,
      catalog: catalogs.pack,
      extension: catalogs.extension,
      stepCeiling: 1_000,
      retry: retryPolicy({ httpMaxRetries: 0, retryBaseMs: 2_000, retryCapMs: 30_000 }),
      executors: {
        wait_event: {
          type: 'wait_event',
          execute: async (step, c) => {
            await db.pool.query(`UPDATE runs SET cancel_requested_at = now() WHERE id = $1`, [
              runId,
            ]);
            return waitEventExecutor.execute(step, c);
          },
        },
      },
    });
    await flagging.runHandler(lease, ctx());
    const s = await state(runId);
    expect(s.run?.status).toBe('cancelled');
    expect(s.steps.map((r) => r.status)).toEqual(['cancelled']);
    expect(s.waitpoints).toEqual([]);
  });

  it('REQ-284: a high-priority run is due with its credit at the deadline, never later', async () => {
    const runId = await start(definition([waitNode({}, null)]), { order_id: 'ord_11' });
    // As enqueue writes a high run: the credit is taken off run_at.
    await db.pool.query(
      `UPDATE jobs SET priority_ms = 5000, run_at = run_at - interval '5 seconds' WHERE run_id = $1`,
      [runId],
    );
    await drive(runId);
    const due = await db.pool.query<{ same: boolean }>(
      `SELECT j.run_at + j.priority_ms * interval '1 millisecond' = w.deadline_at AS same
         FROM jobs j JOIN waitpoints w ON w.run_id = j.run_id WHERE j.run_id = $1`,
      [runId],
    );
    expect(due.rows).toEqual([{ same: true }]);
  });

  it('REQ-284: a run that ended another way takes no event', async () => {
    const runId = await start(definition([waitNode({}, null)]), { order_id: 'ord_12' });
    await drive(runId);
    await db.pool.query(`UPDATE runs SET status = 'failed', finished_at = now() WHERE id = $1`, [
      runId,
    ]);
    expect((await deliver(runId, 'customer.reply', 'ord_12', {})).received).toBeNull();
  });

  it('REQ-284: a received event never satisfies requires_approval', async () => {
    const runId = await start(
      definition([
        waitNode({}, 'refund'),
        {
          id: 'refund',
          type: 'order_action',
          params: { action: 'refund', order_id: '{{trigger.body.order_id}}' },
          next: null,
        },
      ]),
      { order_id: 'ord_9' },
    );
    await drive(runId);
    await deliver(runId, 'customer.reply', 'ord_9', { approved: true });
    await drive(runId);
    const s = await state(runId);
    expect(s.run?.status).toBe('failed');
    expect(s.run?.error?.code).toBe('approval_required');
  });
});
