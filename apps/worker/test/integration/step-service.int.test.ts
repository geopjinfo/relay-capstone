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
import { FakeAiProvider } from '@relay/engine/testing';
import {
  aiExecutor,
  nodeModelKey,
  type NodeModels,
  approvalExecutor,
  conditionExecutor,
  delayExecutor,
  httpRequestExecutor,
  loadCatalog,
  notifyExecutor,
  orderActionExecutor,
  retryPolicy,
  UpstreamError,
  validateDefinition,
  type AiProvider,
  type AttemptRecord,
  type Lease,
  type NodeExecutor,
  type OutboundRequest,
  type StepResult,
  type OutboundResponse,
  type SideEffectClient,
  type WorkflowDefinition,
} from '@relay/engine';
import { newRunId, readJob } from '../../../../test/harness/builders.js';
import { createTestDatabase, type TestDatabase } from '../../../../test/harness/test-db.js';
import type { RunHandlerContext } from '../../src/services/run-handler.js';
import { createLeaseService, type LeaseService } from '../../src/services/lease-service.js';
import { createStepService, type ExecutorRegistry } from '../../src/services/step-service.js';
import type { AiBudgetHolds } from '../../src/services/budget-hold.js';

const WORLD = 'http://mock.test';
const catalog = loadCatalog(
  JSON.parse(
    readFileSync(new URL('../../../../pack/data/node_catalog.json', import.meta.url), 'utf8'),
  ),
);
const log = pino({ level: 'silent' });

let db: TestDatabase;
let pool: { end(): Promise<void> };
let uow: UnitOfWork<Repositories>;
let leases: LeaseService;
let seq = 0;

/** Records each send; `respond` decides the outcome, and can look at the database first. */
interface FakeClient extends SideEffectClient {
  readonly sent: OutboundRequest[];
  respond: (req: OutboundRequest) => Promise<OutboundResponse>;
}

function fakeClient(): FakeClient {
  const client: FakeClient = {
    sent: [],
    respond: (req) =>
      Promise.resolve({
        status: 200,
        body: req.url.includes('/orders/')
          ? { status: 'refunded', reference_id: `ref_${String(client.sent.length)}` }
          : { delivered: true, notification_id: `n_${String(client.sent.length)}` },
        replayed: false,
      }),
    send(req) {
      client.sent.push(req);
      return client.respond(req);
    },
  };
  return client;
}

let client: FakeClient;

/** The notify body's message, without a type assertion. */
function messageOf(req: OutboundRequest): unknown {
  const body = req.body;
  return typeof body === 'object' && body !== null && 'message' in body ? body.message : undefined;
}

function service(
  retries = 2,
  overrides: ExecutorRegistry = {},
  enforceLimits = false,
  costLedger = false,
  aiBudgets?: AiBudgetHolds,
  nodeModels?: NodeModels,
) {
  return createStepService({
    enforceLimits,
    costLedger,
    ...(aiBudgets === undefined ? {} : { aiBudgets }),
    ...(nodeModels === undefined ? {} : { nodeModels }),
    uow,
    catalog,
    stepCeiling: 1_000,
    retry: retryPolicy({ httpMaxRetries: retries, retryBaseMs: 2_000, retryCapMs: 30_000 }),
    // The top of the jitter range: the full base delay.
    random: () => 0.999_999,
    executors: {
      notify: notifyExecutor({ client, mockWorldUrl: WORLD }),
      http_request: httpRequestExecutor({ client }),
      condition: conditionExecutor,
      delay: delayExecutor,
      approval: approvalExecutor,
      order_action: orderActionExecutor({ client, mockWorldUrl: WORLD }),
      ...overrides,
    },
  });
}

const ctx = (): RunHandlerContext => ({
  signal: new AbortController().signal,
  log,
  exclusive: (fn) => fn(),
});

/**
 * A context that records, for each checkpoint, whether it ended the lease, as the heartbeat
 * reads `final`; `after` runs once each checkpoint commits.
 */
function recordingCtx(after?: (index: number) => Promise<void>) {
  const finals: boolean[] = [];
  const controller = new AbortController();
  const context: RunHandlerContext = {
    signal: controller.signal,
    log,
    exclusive: async (fn, options) => {
      const result = await fn();
      const final = options?.final;
      finals.push(typeof final === 'function' ? final(result) : final === true);
      await after?.(finals.length);
      return result;
    },
  };
  return { context, finals, controller };
}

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
    { owner: 'w1', leaseMs: 30_000, heartbeatMs: 5_000, maxReclaims: 10 },
    { log },
  );
});
beforeEach(async () => {
  client = fakeClient();
  // Each test claims only its own run.
  await db.pool.query(
    `UPDATE jobs SET state = 'done', lease_owner = NULL, lease_expires_at = NULL`,
  );
});
afterAll(async () => {
  await pool.end();
  await db.drop();
});

function definition(nodes: WorkflowDefinition['nodes'], maxSteps = 10): WorkflowDefinition {
  seq += 1;
  return {
    id: `wf_steps_${String(seq)}`,
    name: 'Step service test',
    trigger: { type: 'manual' },
    entry: nodes[0]?.id ?? 'none',
    limits: { max_steps: maxSteps },
    nodes,
  };
}

/** Publishes `def` and triggers one run of it, as the api does (SAD 9a). */
async function trigger(
  def: WorkflowDefinition,
  input: Record<string, unknown> = {},
): Promise<string> {
  // Only valid definitions reach a run, as publish guarantees (REQ-003).
  const checked = validateDefinition(def, catalog);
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

async function claim(runId: string): Promise<Lease> {
  const lease = await leases.claim();
  if (lease?.runId !== runId) throw new Error('claimed the wrong run');
  return lease;
}

async function readState(runId: string) {
  const run = await db.pool.query<{
    status: string;
    steps_executed: number;
    current_node_id: string | null;
    error: { code: string; message: string; node_id?: string } | null;
  }>('SELECT status, steps_executed, current_node_id, error FROM runs WHERE id = $1', [runId]);
  const steps = await db.pool.query<{
    step_seq: number;
    node_id: string;
    status: string;
    idempotency_key: string | null;
    attempt: number;
    output: unknown;
    error: { code: string } | null;
  }>(
    `SELECT step_seq, node_id, status, idempotency_key, attempt, output, error
       FROM steps WHERE run_id = $1 ORDER BY step_seq`,
    [runId],
  );
  return { run: run.rows[0], steps: steps.rows, job: await readJob(db.pool, runId) };
}

const say = (id: string, message: string, next?: string) =>
  ({
    id,
    type: 'notify',
    params: { channel: 'chat', to: '#ops', message },
    ...(next === undefined ? {} : { next }),
  }) as const;

describe('step service', () => {
  it('REQ-008: runs each node in its own checkpoint and ends the run succeeded with the job done', async () => {
    const def = definition([
      say('hello', 'Order {{trigger.body.order_id}} received', 'check'),
      {
        id: 'check',
        type: 'condition',
        params: { left: '{{trigger.body.amount}}', op: 'greater_than', right: '100' },
        on_true: 'big',
        on_false: 'small',
      },
      say('big', 'big order'),
      say('small', 'small order'),
    ]);
    const runId = await trigger(def, { order_id: 'o_1', amount: 250 });
    await service().runHandler(await claim(runId), ctx());

    const s = await readState(runId);
    expect(s.run).toMatchObject({ status: 'succeeded', steps_executed: 3, current_node_id: null });
    expect(s.steps.map((r) => [r.step_seq, r.node_id, r.status])).toEqual([
      [1, 'hello', 'succeeded'],
      [2, 'check', 'succeeded'],
      [3, 'big', 'succeeded'],
    ]);
    expect(s.job).toMatchObject({ state: 'done', leaseOwner: null });
    // Templates saw the trigger body; only side effects carry the key.
    expect(client.sent.map((r) => [r.idempotencyKey, messageOf(r)])).toEqual([
      [`${runId}:1`, 'Order o_1 received'],
      [`${runId}:3`, 'big order'],
    ]);
    expect(s.steps[1]?.idempotency_key).toBeNull();
  });

  it('REQ-051: a side effect commits its dispatching row and key before the call is sent', async () => {
    const runId = await trigger(definition([say('only', 'hi')]));
    const seen: unknown[] = [];
    const base = client.respond;
    client.respond = async (req) => {
      // Another connection sees only committed rows.
      const rows = await db.pool.query(
        'SELECT status, idempotency_key FROM steps WHERE run_id = $1',
        [runId],
      );
      seen.push(...rows.rows.map((row: unknown) => row));
      return base(req);
    };
    await service().runHandler(await claim(runId), ctx());
    expect(seen).toEqual([{ status: 'dispatching', idempotency_key: `${runId}:1` }]);
  });

  it('REQ-581: a reclaimed dispatch has unknown evidence before the replacement sends', async () => {
    const runId = await trigger(definition([say('first', 'one')]));
    const crashed = await claim(runId);
    client.respond = () => Promise.reject(new Error('worker killed mid-call'));
    await expect(service().runHandler(crashed, ctx())).rejects.toThrow('worker killed mid-call');
    await db.pool.query(
      `UPDATE jobs SET lease_expires_at = now() - interval '1 second' WHERE run_id = $1`,
      [runId],
    );
    client = fakeClient();
    const respond = client.respond;
    client.respond = async (request) => {
      const { rows } = await db.pool.query('SELECT dispatch_state FROM steps WHERE run_id = $1', [
        runId,
      ]);
      expect(rows).toEqual([{ dispatch_state: 'unknown' }]);
      return respond(request);
    };
    await service().runHandler(await claim(runId), ctx());
    expect(client.sent).toHaveLength(1);
  });

  it('REQ-053: a reclaimed dispatching row is re-sent with its stored key and counted once', async () => {
    const runId = await trigger(definition([say('first', 'one', 'second'), say('second', 'two')]));
    // The first worker crashed after its dispatching checkpoint and before the result.
    const crashed = await claim(runId);
    client.respond = () => Promise.reject(new Error('worker killed mid-call'));
    await expect(service().runHandler(crashed, ctx())).rejects.toThrow('worker killed mid-call');
    expect((await readState(runId)).steps).toMatchObject([
      { step_seq: 1, status: 'dispatching', idempotency_key: `${runId}:1` },
    ]);
    await db.pool.query(
      `UPDATE jobs SET lease_expires_at = now() - interval '1 second' WHERE run_id = $1`,
      [runId],
    );

    const fresh = client;
    client = fakeClient();
    // The receiver kept the first send's answer, so the re-send is a replay (REQ-051).
    client.respond = (req) =>
      Promise.resolve({
        status: 200,
        body: { delivered: true, notification_id: 'n_1' },
        replayed: req.idempotencyKey === `${runId}:1`,
      });
    await service().runHandler(await claim(runId), ctx());
    const s = await readState(runId);
    const first = await db.pool.query<{ attempts: unknown }>(
      'SELECT attempts FROM steps WHERE run_id = $1 AND step_seq = 1',
      [runId],
    );
    expect(first.rows[0]?.attempts).toEqual([{ kind: 'http_call', status: 200, replayed: true }]);
    expect(client.sent.map((r) => r.idempotencyKey)).toEqual([`${runId}:1`, `${runId}:2`]);
    expect(fresh.sent).toHaveLength(1);
    expect(s.run).toMatchObject({ status: 'succeeded', steps_executed: 2 });
    expect(s.steps.map((r) => [r.step_seq, r.status, r.attempt])).toEqual([
      [1, 'succeeded', 1],
      [2, 'succeeded', 1],
    ]);
  });

  it('REQ-004: a run executes its snapshot even after the workflow is edited', async () => {
    const def = definition([say('only', 'from the snapshot')]);
    const runId = await trigger(def);
    await uow.transaction(async (r) => {
      await r.workflows.update(def.id, { ...def, nodes: [say('only', 'edited later')] });
      return { ok: true };
    });
    await service().runHandler(await claim(runId), ctx());
    expect(client.sent.map((r) => messageOf(r))).toEqual(['from the snapshot']);
  });

  it('REQ-012: a permanent upstream failure ends the step and the run failed, naming the node', async () => {
    const runId = await trigger(definition([say('only', 'hi')]));
    client.respond = () =>
      Promise.reject(
        new UpstreamError('upstream_http', 'permanent', 'POST /chat/message returned 400', {
          status: 400,
          body: { error: 'bad channel' },
        }),
      );
    await service().runHandler(await claim(runId), ctx());
    const s = await readState(runId);
    expect(s.run).toMatchObject({
      status: 'failed',
      steps_executed: 1,
      error: { code: 'upstream_http', node_id: 'only' },
    });
    expect(s.steps).toMatchObject([
      {
        step_seq: 1,
        status: 'failed',
        error: { code: 'upstream_http', status: 400, body: { error: 'bad channel' } },
      },
    ]);
    expect(s.job).toMatchObject({ state: 'done' });
  });

  it('REQ-019: an unresolved template writes one failed row with no key and sends nothing', async () => {
    const runId = await trigger(definition([say('only', 'for {{trigger.body.missing}}')]));
    await service().runHandler(await claim(runId), ctx());
    const s = await readState(runId);
    expect(client.sent).toHaveLength(0);
    expect(s.run).toMatchObject({
      status: 'failed',
      steps_executed: 1,
      error: { code: 'template_unresolved' },
    });
    expect(s.steps).toMatchObject([
      {
        step_seq: 1,
        status: 'failed',
        idempotency_key: null,
        error: { code: 'template_unresolved' },
      },
    ]);
  });

  it('REQ-057: the step cap ends the run failed with no row for the refused step', async () => {
    const runId = await trigger(definition([say('a', 'one', 'b'), say('b', 'two')], 1));
    await service().runHandler(await claim(runId), ctx());
    const s = await readState(runId);
    expect(s.run).toMatchObject({
      status: 'failed',
      steps_executed: 1,
      current_node_id: 'b',
      error: { code: 'max_steps_exceeded', node_id: 'b' },
    });
    expect(s.steps.map((r) => r.node_id)).toEqual(['a']);
    expect(client.sent).toHaveLength(1);
  });

  it('REQ-017: a sensitive node with no approval before it fails at runtime and nothing is sent', async () => {
    const runId = await trigger(
      definition([
        {
          id: 'refund',
          type: 'order_action',
          params: { action: 'refund', order_id: 'o_9', amount_usd: 10 },
        },
      ]),
    );
    await service().runHandler(await claim(runId), ctx());
    const s = await readState(runId);
    expect(client.sent).toHaveLength(0);
    expect(s.run).toMatchObject({
      status: 'failed',
      steps_executed: 1,
      error: { code: 'approval_required' },
    });
    expect(s.steps).toMatchObject([{ node_id: 'refund', status: 'failed', idempotency_key: null }]);
  });

  it('REQ-104: a worker whose lease was taken stops at its next checkpoint and writes nothing more', async () => {
    const runId = await trigger(definition([say('first', 'one', 'second'), say('second', 'two')]));
    const stale = await claim(runId);
    client.respond = async (req) => {
      // While the call is in flight the lease lapses and another worker claims the run.
      await db.pool.query(
        `UPDATE jobs SET lease_expires_at = now() - interval '1 second' WHERE run_id = $1`,
        [runId],
      );
      await claim(runId);
      return { status: 200, body: { delivered: true, notification_id: req.url }, replayed: false };
    };
    await expect(service().runHandler(stale, ctx())).rejects.toMatchObject({
      name: 'LeaseLostError',
    });
    const s = await readState(runId);
    expect(s.steps).toMatchObject([{ step_seq: 1, status: 'dispatching' }]);
    expect(s.run).toMatchObject({ steps_executed: 1, status: 'running' });
  });

  it('REQ-012: a transient failure parks the step in retry_wait, releases the lease and never sleeps', async () => {
    const runId = await trigger(definition([say('only', 'hi')]));
    client.respond = () =>
      Promise.reject(new UpstreamError('upstream_timeout', 'transient', 'no answer in 5000 ms'));
    const started = Date.now();
    await service().runHandler(await claim(runId), ctx());
    expect(Date.now() - started).toBeLessThan(1_500);

    const s = await readState(runId);
    expect(s.run).toMatchObject({ status: 'running', steps_executed: 1 });
    expect(s.steps).toMatchObject([
      { step_seq: 1, status: 'retry_wait', attempt: 1, error: { code: 'upstream_timeout' } },
    ]);
    expect(s.job).toMatchObject({ state: 'ready', leaseOwner: null });
    // The job and the row agree on when the next attempt is due, about one base delay out.
    const due = await db.pool.query<{ same: boolean; ms: number }>(
      `SELECT j.run_at = s.next_attempt_at AS same,
              (extract(epoch FROM s.next_attempt_at - now()) * 1000)::float8 AS ms
         FROM jobs j JOIN steps s ON s.run_id = j.run_id WHERE j.run_id = $1`,
      [runId],
    );
    expect(due.rows[0]?.same).toBe(true);
    expect(due.rows[0]?.ms).toBeGreaterThan(1_500);
    // Not claimable before it's due.
    expect(await leases.claim()).toBeNull();
  });

  it('REQ-054: the next attempt reuses the step_seq and key, and the step is counted once', async () => {
    const runId = await trigger(definition([say('only', 'hi')]));
    let calls = 0;
    const base = client.respond;
    client.respond = (req) => {
      calls += 1;
      return calls === 1
        ? Promise.reject(new UpstreamError('upstream_http', 'transient', '503', { status: 503 }))
        : base(req);
    };
    await service().runHandler(await claim(runId), ctx());
    await db.pool.query('UPDATE jobs SET run_at = now() WHERE run_id = $1', [runId]);
    await service().runHandler(await claim(runId), ctx());

    const s = await readState(runId);
    expect(client.sent.map((r) => r.idempotencyKey)).toEqual([`${runId}:1`, `${runId}:1`]);
    expect(s.run).toMatchObject({ status: 'succeeded', steps_executed: 1 });
    expect(s.steps).toMatchObject([{ step_seq: 1, status: 'succeeded', attempt: 2, error: null }]);
  });

  it('REQ-051: a re-send the receiver replays records replayed: true next to the earlier attempt', async () => {
    const runId = await trigger(definition([say('only', 'hi')]));
    let calls = 0;
    client.respond = () => {
      calls += 1;
      // A 503 retries; the receiver answers the retry from its cache, as after a lost reply.
      return calls === 1
        ? Promise.reject(new UpstreamError('upstream_http', 'transient', '503', { status: 503 }))
        : Promise.resolve({
            status: 200,
            body: { delivered: true, notification_id: 'n_1' },
            replayed: true,
          });
    };
    await service().runHandler(await claim(runId), ctx());
    await db.pool.query('UPDATE jobs SET run_at = now() WHERE run_id = $1', [runId]);
    await service().runHandler(await claim(runId), ctx());

    const rows = await db.pool.query<{ attempts: unknown }>(
      'SELECT attempts FROM steps WHERE run_id = $1',
      [runId],
    );
    expect(rows.rows[0]?.attempts).toEqual([
      { kind: 'http_call', status: 503, replayed: false, errorCode: 'upstream_http' },
      { kind: 'http_call', status: 200, replayed: true },
    ]);
  });

  it('REQ-012: the last allowed attempt failing transiently ends the run failed', async () => {
    const runId = await trigger(definition([say('only', 'hi')]));
    client.respond = () =>
      Promise.reject(new UpstreamError('upstream_network', 'transient', 'ECONNREFUSED'));
    // One retry: two attempts in all.
    await service(1).runHandler(await claim(runId), ctx());
    await db.pool.query('UPDATE jobs SET run_at = now() WHERE run_id = $1', [runId]);
    await service(1).runHandler(await claim(runId), ctx());

    const s = await readState(runId);
    expect(client.sent).toHaveLength(2);
    expect(s.run).toMatchObject({
      status: 'failed',
      error: { code: 'upstream_network', node_id: 'only' },
    });
    expect(s.steps).toMatchObject([{ status: 'failed', attempt: 2 }]);
    expect(s.job).toMatchObject({ state: 'done' });
  });

  it('REQ-010, REQ-055: a delay writes resume_at once, parks in the job run_at, and resumes without counting again', async () => {
    const runId = await trigger(
      definition([
        { id: 'wait', type: 'delay', params: { seconds: 20 }, next: 'after' },
        say('after', 'done'),
      ]),
    );
    await service().runHandler(await claim(runId), ctx());
    let s = await readState(runId);
    expect(s.run).toMatchObject({ status: 'running', steps_executed: 1 });
    expect(s.steps).toMatchObject([{ step_seq: 1, node_id: 'wait', status: 'waiting' }]);
    expect(s.job).toMatchObject({ state: 'ready', leaseOwner: null });
    const times = await db.pool.query<{ same: boolean; resume_at: Date }>(
      `SELECT j.run_at = s.resume_at AS same, s.resume_at
         FROM jobs j JOIN steps s ON s.run_id = j.run_id WHERE j.run_id = $1`,
      [runId],
    );
    expect(times.rows[0]?.same).toBe(true);
    expect(await leases.claim()).toBeNull();
    expect(client.sent).toHaveLength(0);

    // The delay is over.
    await db.pool.query('UPDATE jobs SET run_at = now() WHERE run_id = $1', [runId]);
    await service().runHandler(await claim(runId), ctx());
    s = await readState(runId);
    expect(s.run).toMatchObject({ status: 'succeeded', steps_executed: 2 });
    expect(s.steps).toMatchObject([
      { step_seq: 1, status: 'succeeded', output: {} },
      { step_seq: 2, node_id: 'after', status: 'succeeded' },
    ]);
    const after = await db.pool.query<{ resume_at: Date }>(
      'SELECT resume_at FROM steps WHERE run_id = $1 AND step_seq = 1',
      [runId],
    );
    expect(after.rows[0]?.resume_at).toEqual(times.rows[0]?.resume_at);
  });

  it('REQ-056: an approval node pauses in one checkpoint, and approve resumes it into the gated refund', async () => {
    const runId = await trigger(
      definition([
        {
          id: 'gate',
          type: 'approval',
          params: { message: 'Refund {{trigger.body.order_id}}?' },
          next: 'refund',
        },
        {
          id: 'refund',
          type: 'order_action',
          params: { action: 'refund', order_id: '{{trigger.body.order_id}}', amount_usd: 25 },
        },
      ]),
      { order_id: 'o_7' },
    );
    await service().runHandler(await claim(runId), ctx());
    let s = await readState(runId);
    expect(s.run).toMatchObject({ status: 'waiting_approval', steps_executed: 1 });
    expect(s.steps).toMatchObject([{ step_seq: 1, node_id: 'gate', status: 'waiting' }]);
    expect(s.job).toMatchObject({ state: 'parked', leaseOwner: null });
    const pending = await db.pool.query<{
      id: string;
      message: string;
      step_seq: number;
      status: string;
    }>('SELECT id, message, step_seq, status FROM approvals WHERE run_id = $1', [runId]);
    expect(pending.rows).toMatchObject([
      { message: 'Refund o_7?', step_seq: 1, status: 'pending' },
    ]);
    expect(client.sent).toHaveLength(0);

    // The api's approve, in its lock order (SAD 9d).
    const approvalId = pending.rows[0]?.id ?? '';
    await uow.transaction(async (r) => {
      await r.jobs.lockForUpdate(runId);
      await r.approvals.decidePending(approvalId, 'approved', 'demo-approver');
      await r.jobs.markReady(runId);
      return { ok: true };
    });
    await service().runHandler(await claim(runId), ctx());
    s = await readState(runId);
    expect(s.run).toMatchObject({ status: 'succeeded', steps_executed: 2 });
    expect(s.steps).toMatchObject([
      {
        step_seq: 1,
        status: 'succeeded',
        output: { decision: 'approved', decided_by: 'demo-approver' },
      },
      { step_seq: 2, node_id: 'refund', status: 'succeeded', idempotency_key: `${runId}:2` },
    ]);
    expect(client.sent.map((r) => [r.url, r.idempotencyKey])).toEqual([
      [`${WORLD}/orders/o_7/refund`, `${runId}:2`],
    ]);
  });
});

describe('cooperative cancel at the fence', () => {
  /** The api's flag path (SAD 9h): the job row lock first, then the flag. */
  async function requestCancel(runId: string, reason?: 'run_timeout'): Promise<void> {
    const res = await uow.transaction(async (r) => ({
      ok: true,
      outcome: await r.runs.requestCancel(runId, reason),
    }));
    expect(res.outcome).toBe('requested');
  }

  it('REQ-234: a limit cancel ends the run with the limit as its code', async () => {
    const runId = await trigger(definition([say('only', 'hi')]));
    const lease = await claim(runId);
    await requestCancel(runId, 'run_timeout');
    await service().runHandler(lease, ctx());

    const s = await readState(runId);
    expect(client.sent).toHaveLength(0);
    expect(s.run).toMatchObject({ status: 'cancelled', error: { code: 'run_timeout' } });
    expect(s.job).toMatchObject({ state: 'done' });
  });

  it('REQ-234: a delay whose limit cancel lands while it runs records the limit on its row', async () => {
    const runId = await trigger(
      definition([
        { id: 'wait', type: 'delay', params: { seconds: 20 }, next: 'after' },
        say('after', 'shipped'),
      ]),
    );
    const delay = {
      type: delayExecutor.type,
      async execute(...args: Parameters<typeof delayExecutor.execute>) {
        await requestCancel(runId, 'run_timeout');
        // A later person's cancel keeps the first request's reason.
        await uow.transaction(async (r) => ({ ok: true, o: await r.runs.requestCancel(runId) }));
        return delayExecutor.execute(...args);
      },
    };
    await service(2, { delay }).runHandler(await claim(runId), ctx());

    const s = await readState(runId);
    expect(s.steps).toMatchObject([
      { step_seq: 1, node_id: 'wait', status: 'cancelled', error: { code: 'run_timeout' } },
    ]);
    expect(s.run).toMatchObject({ status: 'cancelled', error: { code: 'run_timeout' } });
  });

  it('REQ-059: a flag set before a fresh dispatching checkpoint means nothing is sent', async () => {
    const runId = await trigger(definition([say('only', 'hi')]));
    const lease = await claim(runId);
    await requestCancel(runId);
    await service().runHandler(lease, ctx());

    const s = await readState(runId);
    expect(client.sent).toHaveLength(0);
    expect(s.steps).toEqual([]);
    expect(s.run).toMatchObject({
      status: 'cancelled',
      steps_executed: 0,
      current_node_id: null,
      error: { code: 'cancelled' },
    });
    expect(s.job).toMatchObject({ state: 'done', leaseOwner: null });
  });

  it('REQ-059: a flag set during the call records the result and no further node runs', async () => {
    const runId = await trigger(definition([say('first', 'one', 'second'), say('second', 'two')]));
    const base = client.respond;
    client.respond = async (req) => {
      await requestCancel(runId);
      return base(req);
    };
    await service().runHandler(await claim(runId), ctx());

    const s = await readState(runId);
    expect(client.sent.map((r) => r.idempotencyKey)).toEqual([`${runId}:1`]);
    expect(s.steps).toMatchObject([{ step_seq: 1, status: 'succeeded', error: null }]);
    expect(s.run).toMatchObject({
      status: 'cancelled',
      steps_executed: 1,
      error: { code: 'cancelled' },
    });
    expect(s.job).toMatchObject({ state: 'done' });
  });

  it('REQ-059: a cancelled result checkpoint never schedules a retry', async () => {
    const runId = await trigger(definition([say('only', 'hi')]));
    client.respond = async () => {
      await requestCancel(runId);
      throw new UpstreamError('upstream_http', 'transient', '503', { status: 503 });
    };
    await service().runHandler(await claim(runId), ctx());

    const s = await readState(runId);
    expect(client.sent).toHaveLength(1);
    expect(s.steps).toMatchObject([
      { step_seq: 1, status: 'failed', attempt: 1, error: { code: 'upstream_http' } },
    ]);
    expect(s.run).toMatchObject({ status: 'cancelled', error: { code: 'cancelled' } });
    expect(s.job).toMatchObject({ state: 'done' });
  });

  it('REQ-059: a reclaimed dispatching row is re-sent with its key first, then the run ends cancelled', async () => {
    const runId = await trigger(definition([say('first', 'one', 'second'), say('second', 'two')]));
    const crashed = await claim(runId);
    client.respond = () => Promise.reject(new Error('worker killed mid-call'));
    await expect(service().runHandler(crashed, ctx())).rejects.toThrow('worker killed mid-call');
    await requestCancel(runId);
    await db.pool.query(
      `UPDATE jobs SET lease_expires_at = now() - interval '1 second' WHERE run_id = $1`,
      [runId],
    );

    client = fakeClient();
    await service().runHandler(await claim(runId), ctx());
    const s = await readState(runId);
    expect(client.sent.map((r) => r.idempotencyKey)).toEqual([`${runId}:1`]);
    expect(s.steps).toMatchObject([{ step_seq: 1, status: 'succeeded', attempt: 1 }]);
    expect(s.run).toMatchObject({
      status: 'cancelled',
      steps_executed: 1,
      error: { code: 'cancelled' },
    });
  });

  it('REQ-059: a delay never starts once the flag is set', async () => {
    const runId = await trigger(
      definition([
        { id: 'wait', type: 'delay', params: { seconds: 20 }, next: 'after' },
        say('after', 'shipped'),
      ]),
    );
    const lease = await claim(runId);
    await requestCancel(runId);
    await service().runHandler(lease, ctx());

    const s = await readState(runId);
    expect(client.sent).toHaveLength(0);
    expect(s.steps).toEqual([]);
    expect(s.run).toMatchObject({ status: 'cancelled', steps_executed: 0 });
    expect(s.job).toMatchObject({ state: 'done' });
  });

  it('REQ-059: a delay whose cancel lands while it runs is recorded cancelled and never parks', async () => {
    const runId = await trigger(
      definition([
        { id: 'wait', type: 'delay', params: { seconds: 20 }, next: 'after' },
        say('after', 'shipped'),
      ]),
    );
    const delay = {
      type: delayExecutor.type,
      async execute(...args: Parameters<typeof delayExecutor.execute>) {
        await requestCancel(runId);
        return delayExecutor.execute(...args);
      },
    };
    await service(2, { delay }).runHandler(await claim(runId), ctx());

    const s = await readState(runId);
    expect(s.steps).toMatchObject([
      { step_seq: 1, node_id: 'wait', status: 'cancelled', error: { code: 'cancelled' } },
    ]);
    expect(s.run).toMatchObject({ status: 'cancelled', steps_executed: 1 });
    expect(s.job).toMatchObject({ state: 'done' });
  });
});

describe('step service checkpoints', () => {
  async function requestCancel(runId: string): Promise<void> {
    await uow.transaction(async (r) => ({ ok: true, outcome: await r.runs.requestCancel(runId) }));
  }

  it('REQ-065: only checkpoints that end the lease are final, so the heartbeat runs during calls', async () => {
    const happy = await trigger(definition([say('a', 'one', 'b'), say('b', 'two')]));
    const run1 = recordingCtx();
    await service().runHandler(await claim(happy), run1.context);
    // dispatch a, result a, dispatch b, result b (the last node ends the run).
    expect(run1.finals).toEqual([false, false, false, true]);

    const retried = await trigger(definition([say('only', 'hi')]));
    client.respond = () =>
      Promise.reject(new UpstreamError('upstream_timeout', 'transient', 'no answer'));
    const run2 = recordingCtx();
    await service().runHandler(await claim(retried), run2.context);
    expect(run2.finals).toEqual([false, true]);

    const delayed = await trigger(
      definition([
        { id: 'wait', type: 'delay', params: { seconds: 20 }, next: 'after' },
        say('after', 'x'),
      ]),
    );
    const run3 = recordingCtx();
    await service().runHandler(await claim(delayed), run3.context);
    expect(run3.finals).toEqual([true]);

    const cancelled = await trigger(definition([say('only', 'hi')]));
    const lease = await claim(cancelled);
    await requestCancel(cancelled);
    const run4 = recordingCtx();
    await service().runHandler(lease, run4.context);
    expect(run4.finals).toEqual([true]);
  });

  it('REQ-059: a cancel seen before a node with no dispatching checkpoint means it never runs', async () => {
    const runId = await trigger(
      definition([
        say('a', 'one', 'check'),
        {
          id: 'check',
          type: 'condition',
          params: { left: '1', op: 'equals', right: '1' },
          on_true: 'b',
          on_false: 'b',
        },
        say('b', 'two'),
      ]),
    );
    // The cancel lands right after a's result checkpoint commits.
    const run = recordingCtx(async (i) => {
      if (i === 2) await requestCancel(runId);
    });
    await service().runHandler(await claim(runId), run.context);

    const s = await readState(runId);
    expect(s.steps.map((r) => [r.node_id, r.status])).toEqual([['a', 'succeeded']]);
    expect(s.run).toMatchObject({
      status: 'cancelled',
      steps_executed: 1,
      error: { code: 'cancelled' },
    });
    expect(client.sent).toHaveLength(1);
    expect(run.finals).toEqual([false, false, true]);
  });

  it('REQ-066: an attempt aborted in flight commits nothing and leaves its dispatching row open', async () => {
    const runId = await trigger(definition([say('only', 'hi')]));
    const run = recordingCtx();
    const base = client.respond;
    client.respond = (req) => {
      // The drain deadline fires while the call is in flight; the call itself still answers.
      run.controller.abort();
      return base(req);
    };
    await service().runHandler(await claim(runId), run.context);

    const s = await readState(runId);
    expect(s.steps).toMatchObject([{ step_seq: 1, status: 'dispatching', attempt: 1 }]);
    expect(s.run).toMatchObject({ status: 'running', steps_executed: 1 });
    expect(s.job).toMatchObject({ state: 'leased' });
  });

  it('REQ-021: stored input has credential headers redacted while the call sends the real values', async () => {
    const runId = await trigger(
      definition([
        {
          id: 'call',
          type: 'http_request',
          params: {
            method: 'POST',
            url: `${WORLD}/echo`,
            headers: { Authorization: 'Bearer test-only-token', 'X-Trace': 'keep' },
            body: { a: 1 },
          },
        },
      ]),
    );
    await service().runHandler(await claim(runId), ctx());

    expect(client.sent[0]?.headers).toMatchObject({ Authorization: 'Bearer test-only-token' });
    const stored = await db.pool.query<{ resolved_input: { headers: Record<string, string> } }>(
      'SELECT resolved_input FROM steps WHERE run_id = $1',
      [runId],
    );
    expect(stored.rows[0]?.resolved_input.headers).toEqual({
      Authorization: '[Redacted]',
      'X-Trace': 'keep',
    });
  });
});

describe('step attempts and tokens', () => {
  const triage = {
    id: 'classify',
    type: 'ai',
    params: {
      prompt: 'Classify: {{trigger.body.message}}',
      output_schema: {
        type: 'object',
        properties: {
          category: { type: 'string', enum: ['refund_request', 'complaint', 'question'] },
          priority: { type: 'string', enum: ['low', 'medium', 'high'] },
          summary: { type: 'string', maxLength: 300 },
        },
        required: ['category', 'priority', 'summary'],
        additionalProperties: false,
      },
    },
  } as const;

  const ai = (provider: AiProvider) =>
    aiExecutor({ provider, model: 'alpha-small', maxTokens: 512, timeoutMs: 15_000 });

  async function usage(runId: string) {
    const step = await db.pool.query<{
      status: string;
      attempts: { kind: string; call?: number }[] | null;
      tokens_prompt: number | null;
      tokens_completion: number | null;
    }>('SELECT status, attempts, tokens_prompt, tokens_completion FROM steps WHERE run_id = $1', [
      runId,
    ]);
    const run = await db.pool.query<{ status: string; ai_tokens_used: number }>(
      'SELECT status, ai_tokens_used FROM runs WHERE id = $1',
      [runId],
    );
    return { steps: step.rows, run: run.rows[0] };
  }

  it('REQ-014: an ai step stores its call record and tokens, and the run adds them up', async () => {
    const runId = await trigger(definition([triage]), { message: 'where is my order?' });
    await service(2, { ai: ai(new FakeAiProvider({ mode: 'canned' })) }).runHandler(
      await claim(runId),
      ctx(),
    );
    const u = await usage(runId);
    expect(u.steps).toMatchObject([
      { status: 'succeeded', attempts: [{ kind: 'ai_call', call: 1 }] },
    ]);
    const step = u.steps[0];
    const total = (step?.tokens_prompt ?? 0) + (step?.tokens_completion ?? 0);
    expect(total).toBeGreaterThan(0);
    expect(u.run).toMatchObject({ status: 'succeeded', ai_tokens_used: total });
  });

  it('REQ-419: each model call carries the step key {run_id}:{step_seq} and the run trace id', async () => {
    const provider = new FakeAiProvider({ mode: 'canned' });
    const runId = await trigger(definition([triage]), { message: 'where is my order?' });
    await service(2, { ai: ai(provider) }).runHandler(await claim(runId), ctx());
    expect(provider.calls.map((c) => [c.stepKey, c.traceId])).toEqual([
      [`${runId}:1`, 'a'.repeat(32)],
    ]);
  });

  const capped = (cap: number): WorkflowDefinition => {
    const def = definition([
      { ...triage, next: 'again' },
      { ...triage, id: 'again' },
    ]);
    return { ...def, limits: { ...def.limits, max_ai_tokens: cap } };
  };

  it('REQ-234: with limits enforced, the AI step after the budget is spent fails ai_token_cap and ends the run', async () => {
    const provider = new FakeAiProvider({ mode: 'canned' });
    const runId = await trigger(capped(1), { message: 'where is my order?' });
    await service(2, { ai: ai(provider) }, true).runHandler(await claim(runId), ctx());
    const state = await readState(runId);
    expect(provider.calls).toHaveLength(1);
    expect(state.steps.map((s) => [s.node_id, s.status, s.error?.code ?? null])).toEqual([
      ['classify', 'succeeded', null],
      ['again', 'failed', 'ai_token_cap'],
    ]);
    expect(state.run).toMatchObject({
      status: 'failed',
      error: { code: 'ai_token_cap', node_id: 'again' },
    });
    expect(state.job.state).toBe('done');
  });

  it('REQ-234: the budget counts tokens earlier claims spent, and 0 never calls the model', async () => {
    const provider = new FakeAiProvider({ mode: 'canned' });
    const spentBefore = await trigger(capped(500), { message: 'hi' });
    await db.pool.query('UPDATE runs SET ai_tokens_used = 500 WHERE id = $1', [spentBefore]);
    await service(2, { ai: ai(provider) }, true).runHandler(await claim(spentBefore), ctx());
    const zero = await trigger(capped(0), { message: 'hi' });
    await service(2, { ai: ai(provider) }, true).runHandler(await claim(zero), ctx());
    expect(provider.calls).toHaveLength(0);
    for (const runId of [spentBefore, zero]) {
      expect((await readState(runId)).run).toMatchObject({
        status: 'failed',
        error: { code: 'ai_token_cap', node_id: 'classify' },
      });
    }
  });

  it('REQ-234: a spent budget stops only AI steps; a notify after it still runs', async () => {
    const def = definition([{ ...say('tell', 'hello'), id: 'tell' }]);
    const runId = await trigger({ ...def, limits: { ...def.limits, max_ai_tokens: 0 } });
    await service(2, {}, true).runHandler(await claim(runId), ctx());
    expect((await readState(runId)).run?.status).toBe('succeeded');
  });

  it('REQ-234: with the flag off (its default, and forced off under graded), max_ai_tokens is not enforced', async () => {
    const provider = new FakeAiProvider({ mode: 'canned' });
    const runId = await trigger(capped(0), { message: 'hi' });
    await service(2, { ai: ai(provider) }).runHandler(await claim(runId), ctx());
    expect(provider.calls).toHaveLength(2);
    expect((await readState(runId)).run?.status).toBe('succeeded');
  });

  async function ledger(runId: string) {
    const res = await db.pool.query<{
      call_no: number;
      prompt_tokens: number;
      completion_tokens: number;
      cost_micros: string | null;
      cost_source: string;
    }>(
      `SELECT call_no, prompt_tokens, completion_tokens, cost_micros, cost_source
       FROM ai_cost_ledger WHERE run_id = $1 ORDER BY step_seq, attempt, call_no`,
      [runId],
    );
    return res.rows;
  }

  it('REQ-281: with the cost ledger on, each model call goes on the books with the tokens the run counted', async () => {
    const runId = await trigger(definition([triage]), { message: 'hi' });
    await service(
      2,
      { ai: ai(new FakeAiProvider({ mode: 'malformed', malformedCalls: 1 })) },
      false,
      true,
    ).runHandler(await claim(runId), ctx());
    const rows = await ledger(runId);
    // The first call and its repair; the mock model is priced at zero, not left unpriced.
    expect(rows.map((r) => [r.call_no, r.cost_micros, r.cost_source])).toEqual([
      [1, '0', 'price_table'],
      [2, '0', 'price_table'],
    ]);
    const booked = rows.reduce((n, r) => n + r.prompt_tokens + r.completion_tokens, 0);
    expect((await usage(runId)).run).toMatchObject({ status: 'succeeded', ai_tokens_used: booked });
  });

  it("REQ-281: a provider's reported cost is booked as the provider's, rounded up to a micro-dollar", async () => {
    const fake = new FakeAiProvider({ mode: 'canned' });
    const priced: AiProvider = {
      complete: async (req, signal) => ({
        ...(await fake.complete(req, signal)),
        meta: { usage_cost_usd: '0.0000421' },
      }),
    };
    const runId = await trigger(definition([triage]), { message: 'hi' });
    await service(2, { ai: ai(priced) }, false, true).runHandler(await claim(runId), ctx());
    expect((await ledger(runId)).map((r) => [r.cost_micros, r.cost_source])).toEqual([
      ['43', 'provider'],
    ]);
  });

  it('REQ-281: a step that fails after its repair still books both calls, matching the run tokens', async () => {
    const runId = await trigger(definition([triage]), { message: 'hi' });
    await service(2, { ai: ai(new FakeAiProvider({ mode: 'malformed' })) }, false, true).runHandler(
      await claim(runId),
      ctx(),
    );
    const rows = await ledger(runId);
    expect(rows.map((r) => r.call_no)).toEqual([1, 2]);
    const booked = rows.reduce((n, r) => n + r.prompt_tokens + r.completion_tokens, 0);
    expect((await usage(runId)).run).toMatchObject({ status: 'failed', ai_tokens_used: booked });
  });

  it('REQ-281: a run cancelled at the result checkpoint still books the calls it made', async () => {
    const runId = await trigger(definition([triage]), { message: 'hi' });
    const lease = await claim(runId);
    const fake = new FakeAiProvider({ mode: 'canned' });
    const cancelling: AiProvider = {
      complete: async (req, signal) => {
        const res = await fake.complete(req, signal);
        await db.pool.query('UPDATE runs SET cancel_requested_at = now() WHERE id = $1', [runId]);
        return res;
      },
    };
    await service(2, { ai: ai(cancelling) }, false, true).runHandler(lease, ctx());
    const rows = await ledger(runId);
    expect(rows).toHaveLength(1);
    expect((await usage(runId)).run).toMatchObject({
      status: 'cancelled',
      ai_tokens_used: (rows[0]?.prompt_tokens ?? 0) + (rows[0]?.completion_tokens ?? 0),
    });
  });

  it('REQ-281: with the flag off (its default), nothing is booked', async () => {
    const runId = await trigger(definition([triage]), { message: 'hi' });
    await service(2, { ai: ai(new FakeAiProvider({ mode: 'canned' })) }).runHandler(
      await claim(runId),
      ctx(),
    );
    expect((await usage(runId)).run?.status).toBe('succeeded');
    expect(await ledger(runId)).toEqual([]);
  });

  describe('AI budget holds (REQ-417)', () => {
    // $1 per million tokens either way, so a hold in micro-dollars is its token count.
    const HOLDS: AiBudgetHolds = { model: 'budget-test-model', maxTokens: 512, timeoutMs: 15_000 };
    beforeAll(async () => {
      await db.pool.query(
        `INSERT INTO ai_prices (model, effective_from, input_per_million_micros, output_per_million_micros, source)
         VALUES ('budget-test-model', now() - interval '1 day', 1000000, 1000000, 'test'),
                ('budget-pricey-model', now() - interval '1 day', 1000000000, 1000000000, 'test')`,
      );
    });
    beforeEach(async () => {
      await db.pool.query('DELETE FROM ai_budgets');
      await db.pool.query('DELETE FROM ai_budget_holds');
    });
    afterAll(async () => {
      await db.pool.query('DELETE FROM ai_budgets');
      await db.pool.query('DELETE FROM ai_budget_holds');
    });
    const budget = (scope: string, workflowId: string, limit: number) =>
      db.pool.query(
        `INSERT INTO ai_budgets (workspace_id, scope, workflow_id, limit_micros)
         VALUES ('ws_default', $1, $2, $3)`,
        [scope, workflowId, limit],
      );
    const holdsOf = async (runId: string) =>
      (await db.pool.query('SELECT 1 FROM ai_budget_holds WHERE run_id = $1', [runId])).rowCount;
    const run = (provider: AiProvider, runId: string, holds: AiBudgetHolds | null = HOLDS) =>
      claim(runId).then((lease) =>
        service(2, { ai: ai(provider) }, false, true, holds ?? undefined).runHandler(lease, ctx()),
      );

    it('REQ-417: a step whose most expensive outcome does not fit the workspace budget fails before calling the model', async () => {
      await budget('workspace', '', 1_000);
      const provider = new FakeAiProvider({ mode: 'canned' });
      const runId = await trigger(definition([triage]), { message: 'hi' });
      await run(provider, runId);
      expect(provider.calls).toHaveLength(0);
      const { run: row } = await readState(runId);
      expect(row).toMatchObject({
        status: 'failed',
        error: { code: 'ai_budget_exceeded', node_id: 'classify' },
      });
      expect(JSON.stringify(row?.error)).toContain(
        "the workspace's monthly AI budget is $0.001000",
      );
      expect(await ledger(runId)).toEqual([]);
      expect(await holdsOf(runId)).toBe(0);
    });

    it('REQ-417: a step that fits runs, books its cost and drops its hold in the same checkpoint', async () => {
      await budget('workspace', '', 1_000_000);
      await budget('workflow', 'wf_some_other', 10);
      const provider = new FakeAiProvider({ mode: 'canned' });
      const runId = await trigger(definition([triage]), { message: 'hi' });
      await run(provider, runId);
      expect(provider.calls).toHaveLength(1);
      expect((await readState(runId)).run?.status).toBe('succeeded');
      expect(await ledger(runId)).toHaveLength(1);
      expect(await holdsOf(runId)).toBe(0);
    });

    const withModels = (provider: AiProvider, allowed: ReadonlySet<string>) =>
      aiExecutor({
        provider,
        model: 'budget-test-model',
        maxTokens: 512,
        timeoutMs: 15_000,
        allowedModels: allowed,
      });
    const choices = (
      workflowId: string,
      model: string,
      allowed: readonly string[],
    ): NodeModels => ({
      byNode: new Map([[nodeModelKey(workflowId, 'classify'), model]]),
      allowed: new Set(['budget-test-model', ...allowed]),
    });
    const modelsBooked = async (runId: string) =>
      (
        await db.pool.query<{ model_requested: string; cost_micros: string | null }>(
          `SELECT model_requested, cost_micros FROM ai_cost_ledger
           WHERE run_id = $1 ORDER BY step_seq, attempt, call_no`,
          [runId],
        )
      ).rows;

    it("REQ-289: a node's own model is the one called, booked and priced for its hold", async () => {
      await budget('workspace', '', 1_000_000);
      const def = definition([triage]);
      const models = choices(def.id, 'budget-pricey-model', ['budget-pricey-model']);
      const fits = new FakeAiProvider({ mode: 'canned' });
      const other = await trigger(definition([triage]), { message: 'hi' });
      await claim(other).then((lease) =>
        service(2, { ai: withModels(fits, models.allowed) }, false, true, HOLDS, models).runHandler(
          lease,
          ctx(),
        ),
      );
      // Another workflow's node has no choice: the default model is called and the hold fits.
      expect(fits.calls.map((c) => c.model)).toEqual(['budget-test-model']);
      expect((await readState(other)).run?.status).toBe('succeeded');
      expect((await modelsBooked(other)).map((r) => r.model_requested)).toEqual([
        'budget-test-model',
      ]);

      const provider = new FakeAiProvider({ mode: 'canned' });
      const runId = await trigger(def, { message: 'hi' });
      await claim(runId).then((lease) =>
        service(
          2,
          { ai: withModels(provider, models.allowed) },
          false,
          true,
          HOLDS,
          models,
        ).runHandler(lease, ctx()),
      );
      // The same budget can't hold the pricier model's worst case, so nothing is called.
      expect(provider.calls).toHaveLength(0);
      expect((await readState(runId)).run?.error).toMatchObject({ code: 'ai_budget_exceeded' });

      // Without budgets the same node calls its own model, and the ledger books it at its price.
      const chosen = new FakeAiProvider({ mode: 'canned' });
      const free = await trigger(def, { message: 'hi' });
      await claim(free).then((lease) =>
        service(
          2,
          { ai: withModels(chosen, models.allowed) },
          false,
          true,
          undefined,
          models,
        ).runHandler(lease, ctx()),
      );
      expect(chosen.calls.map((c) => c.model)).toEqual(['budget-pricey-model']);
      expect((await readState(free)).run?.status).toBe('succeeded');
      const booked = await modelsBooked(free);
      expect(booked.map((r) => r.model_requested)).toEqual(['budget-pricey-model']);
      // $1,000 per million tokens: the cost is a thousand micro-dollars a token, not one.
      const tokens = (await ledger(free))[0];
      expect(Number(booked[0]?.cost_micros)).toBe(
        1_000 * ((tokens?.prompt_tokens ?? 0) + (tokens?.completion_tokens ?? 0)),
      );
    });

    it('REQ-289: a retry after a redeploy with a changed map asks for the model the run pinned', async () => {
      const def = definition([triage]);
      const before = choices(def.id, 'budget-pricey-model', ['budget-pricey-model', 'gamma-mini']);
      const after = choices(def.id, 'gamma-mini', ['budget-pricey-model', 'gamma-mini']);
      const calls: string[] = [];
      // The first call times out, so the step parks in retry_wait; the retry answers.
      const flaky: AiProvider = {
        complete: (request, signal) => {
          calls.push(request.model);
          return calls.length === 1
            ? Promise.reject(new UpstreamError('upstream_timeout', 'transient', 'no answer'))
            : new FakeAiProvider({ mode: 'canned' }).complete(request, signal);
        },
      };
      const runId = await trigger(def, { message: 'hi' });
      await service(
        2,
        { ai: withModels(flaky, before.allowed) },
        false,
        true,
        undefined,
        before,
      ).runHandler(await claim(runId), ctx());
      expect((await readState(runId)).steps).toMatchObject([{ status: 'retry_wait' }]);

      await db.pool.query('UPDATE jobs SET run_at = now() WHERE run_id = $1', [runId]);
      await service(
        2,
        { ai: withModels(flaky, after.allowed) },
        false,
        true,
        undefined,
        after,
      ).runHandler(await claim(runId), ctx());
      expect(calls).toEqual(['budget-pricey-model', 'budget-pricey-model']);
      expect((await readState(runId)).run?.status).toBe('succeeded');
      // The timed-out call had no answer to book; the retry's call is booked at the pinned model.
      expect((await modelsBooked(runId)).map((r) => r.model_requested)).toEqual([
        'budget-pricey-model',
      ]);
      const pinned = await db.pool.query('SELECT ai_node_models FROM runs WHERE id = $1', [runId]);
      expect(pinned.rows[0]).toEqual({ ai_node_models: { classify: 'budget-pricey-model' } });
    });

    it('REQ-289: a pinned model taken off the allowlist fails closed before any hold or call', async () => {
      await budget('workspace', '', 1_000_000_000_000);
      const def = definition([triage]);
      const runId = await trigger(def, { message: 'hi' });
      await db.pool.query(`UPDATE runs SET ai_node_models = $2 WHERE id = $1`, [
        runId,
        JSON.stringify({ classify: 'budget-pricey-model' }),
      ]);
      // The redeployed worker no longer allows the model this run pinned.
      const now: NodeModels = { byNode: new Map(), allowed: new Set(['budget-test-model']) };
      const provider = new FakeAiProvider({ mode: 'canned' });
      await service(
        2,
        { ai: withModels(provider, now.allowed) },
        false,
        true,
        HOLDS,
        now,
      ).runHandler(await claim(runId), ctx());
      expect(provider.calls).toHaveLength(0);
      expect(await holdsOf(runId)).toBe(0);
      expect((await readState(runId)).run).toMatchObject({
        status: 'failed',
        error: { code: 'ai_model_not_allowed', node_id: 'classify' },
      });
    });

    it('REQ-289: with the flag off nothing is pinned and the default model is called', async () => {
      const provider = new FakeAiProvider({ mode: 'canned' });
      const runId = await trigger(definition([triage]), { message: 'hi' });
      await service(2, { ai: ai(provider) }).runHandler(await claim(runId), ctx());
      expect(provider.calls.map((c) => c.model)).toEqual(['alpha-small']);
      const pinned = await db.pool.query('SELECT ai_node_models FROM runs WHERE id = $1', [runId]);
      expect(pinned.rows[0]).toEqual({ ai_node_models: null });
    });

    it('REQ-417: live holds of steps running elsewhere count against the budget, expired ones do not', async () => {
      await budget('workspace', '', 1_000_000);
      await db.pool.query(
        `INSERT INTO ai_budget_holds (run_id, step_seq, attempt, workspace_id, workflow_id, hold_micros, expires_at)
         VALUES ('run_elsewhere_live', 1, 1, 'ws_default', 'wf_x', 999000, now() + interval '1 minute'),
                ('run_elsewhere_gone', 1, 1, 'ws_default', 'wf_x', 999000, now() - interval '1 second')`,
      );
      const provider = new FakeAiProvider({ mode: 'canned' });
      const blocked = await trigger(definition([triage]), { message: 'hi' });
      await run(provider, blocked);
      expect((await readState(blocked)).run?.error).toMatchObject({ code: 'ai_budget_exceeded' });
      expect(JSON.stringify((await readState(blocked)).run?.error)).toContain('$0.999000 held');
      // The expired hold was cleared, and once the live one ends the next run fits.
      expect(await holdsOf('run_elsewhere_gone')).toBe(0);
      await db.pool.query('DELETE FROM ai_budget_holds');
      const fits = await trigger(definition([triage]), { message: 'hi' });
      await run(provider, fits);
      expect((await readState(fits)).run?.status).toBe('succeeded');
    });

    it("REQ-417: a run cap is checked against this run's own spend, for every workflow or one", async () => {
      await budget('run', '', 1_000);
      const provider = new FakeAiProvider({ mode: 'canned' });
      const runId = await trigger(definition([triage]), { message: 'hi' });
      await run(provider, runId);
      expect(provider.calls).toHaveLength(0);
      expect(JSON.stringify((await readState(runId)).run?.error)).toContain(
        'the AI cap on each run is $0.001000',
      );
    });

    it('REQ-417: a fully spent budget stops even a model with no price, which holds nothing', async () => {
      await budget('workspace', '', 0);
      const provider = new FakeAiProvider({ mode: 'canned' });
      const runId = await trigger(definition([triage]), { message: 'hi' });
      await run(provider, runId, { ...HOLDS, model: 'no-price-model' });
      expect(provider.calls).toHaveLength(0);
      expect((await readState(runId)).run?.error).toMatchObject({ code: 'ai_budget_exceeded' });
    });

    it('REQ-417: a run cancelled before its ai step takes no hold and makes no call', async () => {
      await budget('workspace', '', 1_000_000);
      const provider = new FakeAiProvider({ mode: 'canned' });
      const runId = await trigger(definition([triage]), { message: 'hi' });
      await db.pool.query('UPDATE runs SET cancel_requested_at = now() WHERE id = $1', [runId]);
      await run(provider, runId);
      expect(provider.calls).toHaveLength(0);
      expect((await readState(runId)).run?.status).toBe('cancelled');
      expect(await holdsOf(runId)).toBe(0);
    });

    it('REQ-417: the hold is dropped when the attempt fails after its repair, and when a cancel lands mid-call', async () => {
      await budget('workspace', '', 1_000_000);
      const failing = await trigger(definition([triage]), { message: 'hi' });
      await run(new FakeAiProvider({ mode: 'malformed' }), failing);
      expect((await readState(failing)).run?.status).toBe('failed');
      expect(await ledger(failing)).toHaveLength(2);
      expect(await holdsOf(failing)).toBe(0);

      const cancelled = await trigger(definition([triage]), { message: 'hi' });
      const fake = new FakeAiProvider({ mode: 'canned' });
      let heldDuringCall: number | null = null;
      const cancelling: AiProvider = {
        complete: async (req, signal) => {
          heldDuringCall = await holdsOf(cancelled);
          const res = await fake.complete(req, signal);
          await db.pool.query('UPDATE runs SET cancel_requested_at = now() WHERE id = $1', [
            cancelled,
          ]);
          return res;
        },
      };
      await run(cancelling, cancelled);
      expect(heldDuringCall).toBe(1);
      expect((await readState(cancelled)).run?.status).toBe('cancelled');
      expect(await holdsOf(cancelled)).toBe(0);
    });

    it('REQ-417: with the flag off (its default), budgets are not enforced', async () => {
      await budget('workspace', '', 0);
      const provider = new FakeAiProvider({ mode: 'canned' });
      const runId = await trigger(definition([triage]), { message: 'hi' });
      await run(provider, runId, null);
      expect((await readState(runId)).run?.status).toBe('succeeded');
    });
  });

  it('REQ-014: an ai step that fails after its repair still counts the tokens of both calls', async () => {
    const runId = await trigger(definition([triage]), { message: 'hi' });
    await service(2, { ai: ai(new FakeAiProvider({ mode: 'malformed' })) }).runHandler(
      await claim(runId),
      ctx(),
    );
    const u = await usage(runId);
    expect(u.steps).toMatchObject([
      {
        status: 'failed',
        attempts: [
          { kind: 'ai_call', call: 1 },
          { kind: 'ai_call', call: 2 },
        ],
      },
    ]);
    const step = u.steps[0];
    // Both calls' tokens, not just the repair's: the row equals the sum of its call records.
    const calls = await db.pool.query<{ total: number }>(
      `SELECT sum((a->'tokens'->>'prompt')::int + (a->'tokens'->>'completion')::int)::int AS total
         FROM steps, jsonb_array_elements(attempts) a WHERE run_id = $1`,
      [runId],
    );
    const rowTotal = (step?.tokens_prompt ?? 0) + (step?.tokens_completion ?? 0);
    expect(calls.rows[0]?.total).toBe(rowTotal);
    expect(u.run).toMatchObject({ status: 'failed', ai_tokens_used: rowTotal });
  });

  const record = (call: 1 | 2): AttemptRecord => ({
    kind: 'ai_call',
    call,
    promptVersion: 'v1',
    modelRequested: 'alpha-small',
    modelReturned: 'alpha-small',
    messages: [],
    rawText: '',
    validationErrors: [],
    tokens: { prompt: call, completion: call },
    finishReason: 'stop',
  });

  /** An `ai` executor that returns `results` in order, one per call. */
  function scripted(results: StepResult[]): NodeExecutor {
    return {
      type: 'ai',
      execute: () => {
        const next = results.shift();
        if (next === undefined) throw new Error('called too often');
        return Promise.resolve(next);
      },
    };
  }

  const transient: StepResult = {
    kind: 'failed',
    error: { code: 'upstream_timeout', message: 'no answer' },
    class: 'transient',
    tokens: { prompt: 1, completion: 2 },
    attempts: [record(1)],
  };

  it('REQ-014: a retried step keeps earlier attempts and sums its tokens across claims', async () => {
    const results: StepResult[] = [
      {
        kind: 'failed',
        error: { code: 'upstream_timeout', message: 'no answer' },
        class: 'transient',
        tokens: { prompt: 1, completion: 2 },
        attempts: [record(1)],
      },
      {
        kind: 'succeeded',
        output: { category: 'question', priority: 'low', summary: 's' },
        next: null,
        tokens: { prompt: 3, completion: 4 },
        attempts: [record(2)],
      },
    ];
    const ai = scripted(results);
    const runId = await trigger(definition([triage]), { message: 'hi' });
    await service(2, { ai }).runHandler(await claim(runId), ctx());
    await db.pool.query('UPDATE jobs SET run_at = now() WHERE run_id = $1', [runId]);
    await service(2, { ai }).runHandler(await claim(runId), ctx());

    const u = await usage(runId);
    expect(u.steps).toMatchObject([
      {
        status: 'succeeded',
        attempts: [{ call: 1 }, { call: 2 }],
        tokens_prompt: 4,
        tokens_completion: 6,
      },
    ]);
    expect(u.run).toMatchObject({ status: 'succeeded', ai_tokens_used: 10 });
  });

  it('REQ-014: a transient failure then a permanent one on the next claim counts both attempts', async () => {
    const ai = scripted([
      transient,
      {
        kind: 'failed',
        error: { code: 'ai_output_invalid', message: 'schema' },
        class: 'permanent',
        tokens: { prompt: 3, completion: 4 },
        attempts: [record(2)],
      },
    ]);
    const runId = await trigger(definition([triage]), { message: 'hi' });
    await service(2, { ai }).runHandler(await claim(runId), ctx());
    await db.pool.query('UPDATE jobs SET run_at = now() WHERE run_id = $1', [runId]);
    await service(2, { ai }).runHandler(await claim(runId), ctx());

    const u = await usage(runId);
    expect(u.steps).toMatchObject([
      {
        status: 'failed',
        attempts: [{ call: 1 }, { call: 2 }],
        tokens_prompt: 4,
        tokens_completion: 6,
      },
    ]);
    expect(u.run).toMatchObject({ status: 'failed', ai_tokens_used: 10 });
  });

  it('REQ-014: an ai result recorded under a cancel still counts its tokens', async () => {
    const runId = await trigger(definition([triage]), { message: 'hi' });
    const ai: NodeExecutor = {
      type: 'ai',
      async execute() {
        // The cancel lands while the model call is in flight.
        await uow.transaction(async (r) => ({ ok: true, o: await r.runs.requestCancel(runId) }));
        return {
          kind: 'succeeded',
          output: { category: 'question', priority: 'low', summary: 's' },
          next: null,
          tokens: { prompt: 5, completion: 6 },
          attempts: [record(1)],
        };
      },
    };
    await service(2, { ai }).runHandler(await claim(runId), ctx());

    const u = await usage(runId);
    expect(u.steps).toMatchObject([
      { status: 'succeeded', attempts: [{ call: 1 }], tokens_prompt: 5, tokens_completion: 6 },
    ]);
    expect(u.run).toMatchObject({ status: 'cancelled', ai_tokens_used: 11 });
  });
});
