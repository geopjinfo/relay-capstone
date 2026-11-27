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
  httpRequestExecutor,
  loadCatalog,
  notifyExecutor,
  retryPolicy,
  UpstreamError,
  validateDefinition,
  type Lease,
  type OutboundRequest,
  type OutboundResponse,
  type SideEffectClient,
  type WorkflowDefinition,
} from '@relay/engine';
import { newRunId, readJob } from '../../../../test/harness/builders.js';
import { createTestDatabase, type TestDatabase } from '../../../../test/harness/test-db.js';
import type { RunHandlerContext } from '../../src/runner/run-handler.js';
import { createLeaseService, type LeaseService } from '../../src/services/lease-service.js';
import { createStepService } from '../../src/services/step-service.js';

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
        body:
          req.url.includes('/notify/') || req.url.includes('/chat/') || req.url.includes('/email/')
            ? { delivered: true, notification_id: `n_${String(client.sent.length)}` }
            : { ok: true },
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

function service(retries = 2) {
  return createStepService({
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
    },
  });
}

const ctx = (): RunHandlerContext => ({
  signal: new AbortController().signal,
  log,
  exclusive: (fn) => fn(),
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
    await service().runHandler(await claim(runId), ctx());
    const s = await readState(runId);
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
});
