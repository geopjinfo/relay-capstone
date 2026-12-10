import { readFileSync } from 'node:fs';
import { pino } from 'pino';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  createDb,
  createPool,
  createRepositories,
  createUnitOfWork,
  type NewRetryPolicy,
  type Repositories,
  type UnitOfWork,
} from '@relay/db';
import {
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
import { newRunId } from '../../../../test/harness/builders.js';
import { createTestDatabase, type TestDatabase } from '../../../../test/harness/test-db.js';
import type { RunHandlerContext } from '../../src/services/run-handler.js';
import { createLeaseService, type LeaseService } from '../../src/services/lease-service.js';
import { createStepService } from '../../src/services/step-service.js';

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

/** Fails every send with `error` until `failures` run out, then succeeds. */
class FlakyClient implements SideEffectClient {
  readonly sent: OutboundRequest[] = [];
  constructor(
    private readonly error: () => UpstreamError,
    private failures = Number.POSITIVE_INFINITY,
  ) {}
  send(req: OutboundRequest): Promise<OutboundResponse> {
    this.sent.push(req);
    if (this.failures > 0) {
      this.failures -= 1;
      return Promise.reject(this.error());
    }
    return Promise.resolve({
      status: 200,
      body: { delivered: true, notification_id: 'n_1' },
      replayed: false,
    });
  }
}

const timeout = () => new UpstreamError('upstream_timeout', 'transient', 'no answer in 5000 ms');
const refused = () => new UpstreamError('upstream_network', 'transient', 'ECONNREFUSED');

function service(client: SideEffectClient, retryPolicies: boolean) {
  return createStepService({
    enforceLimits: false,
    uow,
    catalog,
    stepCeiling: 1_000,
    // v1: six attempts, 2 s base.
    retry: retryPolicy({ httpMaxRetries: 5, retryBaseMs: 2_000, retryCapMs: 30_000 }),
    // The top of the jitter range: the full base delay.
    random: () => 0.999_999,
    retryPolicies,
    executors: { notify: notifyExecutor({ client, mockWorldUrl: 'http://mock.test' }) },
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
  await db.pool.query(
    `UPDATE jobs SET state = 'done', lease_owner = NULL, lease_expires_at = NULL`,
  );
});
afterAll(async () => {
  await pool.end();
  await db.drop();
});

function definition(): WorkflowDefinition {
  seq += 1;
  return {
    id: `wf_retry_${String(seq)}`,
    name: 'Retry policy test',
    trigger: { type: 'manual' },
    entry: 'tell',
    limits: { max_steps: 10 },
    nodes: [{ id: 'tell', type: 'notify', params: { channel: 'chat', to: '#ops', message: 'hi' } }],
  };
}

async function publish(def: WorkflowDefinition): Promise<void> {
  if (!validateDefinition(def, catalog).ok) throw new Error('invalid test definition');
  await uow.transaction(async (r) => {
    await r.workflows.create(def);
    await r.workflows.publish(def.id, def);
    return { ok: true };
  });
}

async function trigger(def: WorkflowDefinition): Promise<string> {
  const runId = newRunId();
  await uow.transaction(async (r) => {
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

async function setPolicy(workflowId: string, expected: number, policy: NewRetryPolicy) {
  const saved = await uow.transaction(async (r) => ({
    ok: true,
    value: await r.retryPolicies.put(workflowId, 'tell', expected, policy, 'usr_test'),
  }));
  if (saved.value === undefined) throw new Error('policy write lost');
}

async function claim(runId: string): Promise<Lease> {
  const lease = await leases.claim();
  if (lease?.runId !== runId) throw new Error('claimed the wrong run');
  return lease;
}

/** Runs attempts until the run leaves `running`, making each retry due at once. */
/**
 * The stored delay bracketed by the clock just before the attempt and just after its commit:
 * the write's now() falls between the two, so `min <= delay <= max` holds however long the
 * runner stalls between the commit and this read.
 */
interface DelayWindow {
  readonly min: number;
  readonly max: number;
}

async function drive(runId: string, client: SideEffectClient, retryPolicies = true) {
  const delays: DelayWindow[] = [];
  for (let i = 0; i < 12; i += 1) {
    const before = await db.pool.query<{ t: string }>('SELECT clock_timestamp()::text AS t');
    await service(client, retryPolicies).runHandler(await claim(runId), ctx());
    const state = await db.pool.query<{ status: string; min: number | null; max: number | null }>(
      `SELECT r.status,
              (extract(epoch FROM s.next_attempt_at - clock_timestamp()) * 1000)::float8 AS min,
              (extract(epoch FROM s.next_attempt_at - $2::timestamptz) * 1000)::float8 AS max
         FROM runs r JOIN steps s ON s.run_id = r.id WHERE r.id = $1`,
      [runId, before.rows[0]?.t],
    );
    const row = state.rows[0];
    if (row?.status !== 'running') return { status: row?.status, delays };
    delays.push({ min: row.min ?? Number.NaN, max: row.max ?? Number.NaN });
    await db.pool.query('UPDATE jobs SET run_at = now() WHERE run_id = $1', [runId]);
  }
  throw new Error('run never ended');
}

function expectDelay(window: DelayWindow | undefined, ms: number): void {
  expect(window?.min).toBeLessThanOrEqual(ms);
  expect(window?.max).toBeGreaterThanOrEqual(ms);
}

async function stepOf(runId: string) {
  const res = await db.pool.query<{ status: string; attempt: number; error: { code: string } }>(
    'SELECT status, attempt, error FROM steps WHERE run_id = $1',
    [runId],
  );
  return res.rows[0];
}

describe('node retry policies in the worker (REQ-584)', () => {
  it("REQ-584: a run retries a failing step by its pinned policy's attempts and backoff", async () => {
    const def = definition();
    await publish(def);
    await setPolicy(def.id, 0, {
      maxAttempts: 3,
      baseMs: 400,
      capMs: 500,
      retryOn: ['upstream_timeout'],
    });
    const runId = await trigger(def);
    const client = new FlakyClient(timeout);

    const ended = await drive(runId, client);
    expect(ended.status).toBe('failed');
    expect(client.sent).toHaveLength(3);
    // 400 ms, then 800 ms capped at 500, at the top of the jitter range: 399 and 499.
    expect(ended.delays).toHaveLength(2);
    expectDelay(ended.delays[0], 399);
    expectDelay(ended.delays[1], 499);
    expect(await stepOf(runId)).toMatchObject({ status: 'failed', attempt: 3 });
    // Each attempt kept the step's one key.
    expect(new Set(client.sent.map((r) => r.idempotencyKey))).toEqual(new Set([`${runId}:1`]));
  });

  it('REQ-584: a code the policy leaves out ends the run on its first failure', async () => {
    const def = definition();
    await publish(def);
    await setPolicy(def.id, 0, {
      maxAttempts: 5,
      baseMs: 100,
      capMs: 100,
      retryOn: ['upstream_timeout'],
    });
    const runId = await trigger(def);
    const client = new FlakyClient(refused);

    expect((await drive(runId, client)).status).toBe('failed');
    expect(client.sent).toHaveLength(1);
    expect(await stepOf(runId)).toMatchObject({
      status: 'failed',
      attempt: 1,
      error: { code: 'upstream_network' },
    });
  });

  it('REQ-584: a run keeps the version it pinned when a newer one is written mid-run', async () => {
    const def = definition();
    await publish(def);
    await setPolicy(def.id, 0, {
      maxAttempts: 2,
      baseMs: 100,
      capMs: 100,
      retryOn: ['upstream_timeout'],
    });
    const runId = await trigger(def);
    // Written after the run started, so this run never follows it.
    await setPolicy(def.id, 1, {
      maxAttempts: 10,
      baseMs: 100,
      capMs: 100,
      retryOn: ['upstream_timeout'],
    });
    const client = new FlakyClient(timeout);

    expect((await drive(runId, client)).status).toBe('failed');
    expect(client.sent).toHaveLength(2);
  });

  it('REQ-584: a node with no policy, or a worker with the flag off, keeps the v1 rule', async () => {
    const def = definition();
    await publish(def);
    const noPolicy = await trigger(def);
    const first = new FlakyClient(refused, 2);
    const a = await drive(noPolicy, first);
    expect(a.status).toBe('succeeded');
    expect(first.sent).toHaveLength(3);
    // v1's 2 s base delay at the top of the jitter range, not a policy's.
    expectDelay(a.delays[0], 1_999);

    await setPolicy(def.id, 0, { maxAttempts: 1, baseMs: 100, capMs: 100, retryOn: [] });
    const flagOff = await trigger(def);
    const second = new FlakyClient(refused, 1);
    expect((await drive(flagOff, second, false)).status).toBe('succeeded');
    expect(second.sent).toHaveLength(2);
  });

  it('REQ-584: a permanent failure is never retried, whatever the policy lists', async () => {
    const def = definition();
    await publish(def);
    await setPolicy(def.id, 0, {
      maxAttempts: 5,
      baseMs: 100,
      capMs: 100,
      retryOn: ['upstream_http'],
    });
    const runId = await trigger(def);
    const client = new FlakyClient(
      () => new UpstreamError('upstream_http', 'permanent', '400', { status: 400 }),
    );
    expect((await drive(runId, client)).status).toBe('failed');
    expect(client.sent).toHaveLength(1);
  });

  it('REQ-584: a failure whose run was cancelled meanwhile ends cancelled, never retried', async () => {
    const def = definition();
    await publish(def);
    await setPolicy(def.id, 0, {
      maxAttempts: 5,
      baseMs: 100,
      capMs: 100,
      retryOn: ['upstream_timeout'],
    });
    const runId = await trigger(def);
    const client: SideEffectClient = {
      async send() {
        await uow.transaction(async (r) => ({ ok: true, v: await r.runs.requestCancel(runId) }));
        throw timeout();
      },
    };
    expect((await drive(runId, client)).status).toBe('cancelled');
    expect(await stepOf(runId)).toMatchObject({ status: 'failed', attempt: 1 });
  });
});
