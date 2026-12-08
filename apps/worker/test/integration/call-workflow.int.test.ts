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
  callWorkflowExecutor,
  conditionExecutor,
  extensionStepFeatures,
  loadCatalogs,
  retryPolicy,
  validateDefinition,
  type WorkflowDefinition,
  type NodeDef,
} from '@relay/engine';
import { newRunId } from '../../../../test/harness/builders.js';
import { createTestDatabase, type TestDatabase } from '../../../../test/harness/test-db.js';
import type { RunHandlerContext } from '../../src/services/run-handler.js';
import { createLeaseService, type LeaseService } from '../../src/services/lease-service.js';
import { createStepService } from '../../src/services/step-service.js';

// REQ-285 part one: the worker parks a call_workflow step and resumes it from the child's
// result. Starting the child is the api's router (part two); here the test plays the router's
// delivery, in the api's lock order: the parent's job row, then its waitpoint.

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
    retry: retryPolicy({ httpMaxRetries: 3, retryBaseMs: 2_000, retryCapMs: 30_000 }),
    random: () => 0.5,
    executors: { condition: conditionExecutor, call_workflow: callWorkflowExecutor },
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

function callNode(params: Record<string, unknown>, next: string | null): NodeDef {
  return {
    id: 'call',
    type: 'call_workflow',
    params: {
      workflow_id: 'wf_child',
      input: { order: '{{trigger.body.order_id}}' },
      timeout_seconds: 3600,
      ...params,
    },
    next,
  };
}

const checkChild: NodeDef = {
  id: 'check',
  type: 'condition',
  params: { left: '{{nodes.call.output.status}}', op: 'equals', right: 'succeeded' },
  on_true: null,
  on_false: null,
};

function definition(nodes: readonly NodeDef[]): WorkflowDefinition {
  seq += 1;
  return {
    id: `wf_parent_${String(seq)}`,
    name: 'Parent',
    trigger: { type: 'manual' },
    entry: nodes[0]?.id ?? 'call',
    limits: { max_steps: 10 },
    nodes: [...nodes],
  };
}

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

async function drive(runId: string): Promise<void> {
  const lease = await leases.claim();
  if (lease?.runId !== runId) throw new Error(`claimed ${String(lease?.runId)}, wanted ${runId}`);
  await service().runHandler(lease, ctx());
}

/** What the router does when a child ends: the parent's job row, its waitpoint, then wake. */
async function tell(runId: string, payload: unknown) {
  return uow.transaction(async (r) => {
    await r.jobs.lockForUpdate(runId);
    const received = await r.waitpoints.receiveChildResult(runId, 1, payload);
    if (received !== null && !(await r.jobs.makeDueNow(runId))) throw new Error('job not ready');
    return { ok: true, received };
  });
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
    kind: string;
    request: unknown;
    deadline_at: Date;
  }>('SELECT * FROM waitpoints WHERE run_id = $1 ORDER BY step_seq', [runId]);
  const job = await db.pool.query<{ state: string; run_at: Date }>(
    'SELECT state, run_at FROM jobs WHERE run_id = $1',
    [runId],
  );
  return { run: run.rows[0], steps: steps.rows, waitpoints: wp.rows, job: job.rows[0] };
}

const succeeded = { run_id: 'run_child', status: 'succeeded', output: { ok: 'yes' }, error: null };

describe('call_workflow step in the worker', () => {
  it('REQ-285: only a worker declaring call_workflow_step claims a run that holds one', async () => {
    const runId = await start(definition([callNode({}, null)]), { order_id: 'ord_f' });
    const required = await db.pool.query<{ required_features: string[] }>(
      'SELECT required_features FROM runs WHERE id = $1',
      [runId],
    );
    expect(required.rows[0]?.required_features).toEqual(['call_workflow_step']);
    expect(await plain.claim()).toBeNull();
    expect((await leases.claim())?.runId).toBe(runId);
  });

  it('REQ-285: parks on a child_run waitpoint holding the request, starts no run itself, and is due at the deadline', async () => {
    const before = await db.pool.query<{ n: string }>('SELECT count(*) AS n FROM runs');
    const runId = await start(definition([callNode({}, 'check'), checkChild]), {
      order_id: 'ord_1',
    });
    await drive(runId);
    const s = await state(runId);
    expect(s.run).toMatchObject({ status: 'running', steps_executed: 1 });
    expect(s.steps.map((r) => [r.node_id, r.status])).toEqual([['call', 'waiting']]);
    expect(s.waitpoints).toHaveLength(1);
    expect(s.waitpoints[0]).toMatchObject({
      status: 'pending',
      kind: 'child_run',
      request: { workflow_id: 'wf_child', input: { order: 'ord_1' } },
    });
    expect(s.job?.state).toBe('ready');
    expect(s.job?.run_at.getTime()).toBe(s.waitpoints[0]?.deadline_at.getTime());
    const after = await db.pool.query<{ n: string }>('SELECT count(*) AS n FROM runs');
    expect(Number(after.rows[0]?.n)).toBe(Number(before.rows[0]?.n) + 1);
  });

  it("REQ-285: the child's success resumes the parent with the child's output, uncounted", async () => {
    const runId = await start(definition([callNode({}, 'check'), checkChild]), {
      order_id: 'ord_2',
    });
    await drive(runId);
    expect((await tell(runId, succeeded)).received?.status).toBe('received');
    // The child's end is told once; a second report finds nothing pending.
    expect((await tell(runId, succeeded)).received).toBeNull();
    await drive(runId);
    const s = await state(runId);
    expect(s.run).toMatchObject({ status: 'succeeded', steps_executed: 2 });
    expect(s.steps[0]?.output).toEqual(succeeded);
    expect(s.steps[1]?.output).toMatchObject({ result: true });
  });

  it('REQ-285: a failed child fails the parent with child_run_failed; with on_failure continue the parent goes on', async () => {
    const failed = {
      run_id: 'run_child',
      status: 'failed',
      output: null,
      error: { code: 'upstream_http', message: '500' },
    };
    const strict = await start(definition([callNode({}, null)]), { order_id: 'ord_3' });
    await drive(strict);
    await tell(strict, failed);
    await drive(strict);
    const s = await state(strict);
    expect(s.run?.status).toBe('failed');
    expect(s.run?.error?.code).toBe('child_run_failed');

    const lax = await start(
      definition([callNode({ on_failure: 'continue' }, 'check'), checkChild]),
      {
        order_id: 'ord_4',
      },
    );
    await drive(lax);
    await tell(lax, failed);
    await drive(lax);
    const l = await state(lax);
    expect(l.run?.status).toBe('succeeded');
    expect(l.steps[0]?.output).toMatchObject({ status: 'failed', output: null });
    expect(l.steps[1]?.output).toMatchObject({ result: false });
  });

  it('REQ-285: past the deadline the parent fails with child_run_timed_out, and a late child result is refused', async () => {
    const runId = await start(definition([callNode({ on_failure: 'continue' }, null)]), {
      order_id: 'ord_5',
    });
    await drive(runId);
    await db.pool.query(
      `UPDATE waitpoints SET deadline_at = now() - interval '1 second' WHERE run_id = $1`,
      [runId],
    );
    expect((await tell(runId, succeeded)).received).toBeNull();
    await db.pool.query(`UPDATE jobs SET run_at = now() WHERE run_id = $1`, [runId]);
    await drive(runId);
    const s = await state(runId);
    expect(s.run?.status).toBe('failed');
    expect(s.run?.error?.code).toBe('child_run_timed_out');
    expect(s.waitpoints[0]?.status).toBe('timed_out');
  });

  it('REQ-285: a reclaimed or early-woken parent parks again on the same waitpoint, never a second one', async () => {
    const runId = await start(definition([callNode({}, null)]), { order_id: 'ord_6' });
    await drive(runId);
    await db.pool.query(`UPDATE jobs SET run_at = now() WHERE run_id = $1`, [runId]);
    await drive(runId);
    const s = await state(runId);
    expect(s.run).toMatchObject({ status: 'running', steps_executed: 1 });
    expect(s.waitpoints.map((w) => w.status)).toEqual(['pending']);
    // Parked again for the time left, rounded up to the millisecond, so never before the deadline.
    const lag = (s.job?.run_at.getTime() ?? 0) - (s.waitpoints[0]?.deadline_at.getTime() ?? 0);
    expect(lag).toBeGreaterThanOrEqual(0);
    expect(lag).toBeLessThanOrEqual(1);
  });

  it('REQ-285: a cancel flagged while parked ends the parent and closes its waitpoint, so the child result finds nothing', async () => {
    const runId = await start(definition([callNode({}, null)]), { order_id: 'ord_7' });
    await drive(runId);
    await db.pool.query(`UPDATE runs SET cancel_requested_at = now() WHERE id = $1`, [runId]);
    await db.pool.query(`UPDATE jobs SET run_at = now() WHERE run_id = $1`, [runId]);
    await drive(runId);
    const s = await state(runId);
    expect(s.run?.status).toBe('cancelled');
    expect(s.waitpoints[0]?.status).toBe('closed');
    expect((await tell(runId, succeeded)).received).toBeNull();
  });
});
