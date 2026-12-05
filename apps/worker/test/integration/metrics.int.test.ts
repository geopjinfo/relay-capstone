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
  aiExecutor,
  loadCatalog,
  notifyExecutor,
  retryPolicy,
  UpstreamError,
  type Lease,
  type OutboundResponse,
  type WorkflowDefinition,
} from '@relay/engine';
import { FakeAiProvider } from '@relay/engine/testing';
import { newRunId } from '../../../../test/harness/builders.js';
import { createTestDatabase, type TestDatabase } from '../../../../test/harness/test-db.js';
import { createWorkerMetrics, type WorkerMetrics } from '../../src/observability/metrics.js';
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
let metrics: WorkerMetrics;
let leases: LeaseService;
let seq = 0;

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
});
beforeEach(async () => {
  await db.pool.query(
    `UPDATE jobs SET state = 'done', lease_owner = NULL, lease_expires_at = NULL`,
  );
  metrics = createWorkerMetrics({
    queueDepth: async () =>
      (await uow.transaction(async (r) => ({ ok: true, d: await r.jobs.depthByState() }))).d,
    jobsDueOrLeased: async () =>
      (await uow.transaction(async (r) => ({ ok: true, count: await r.jobs.countDueOrLeased() })))
        .count,
    pool: () => ({ total: 0, idle: 0, waiting: 0 }),
    log,
  });
  leases = createLeaseService(
    uow,
    { owner: 'w-metrics', leaseMs: 30_000, heartbeatMs: 5_000, maxReclaims: 10 },
    { log, metrics },
  );
});
afterAll(async () => {
  await pool.end();
  await db.drop();
});

async function sample(series: string): Promise<number | undefined> {
  const text = await metrics.registry.metrics();
  const line = text.split('\n').find((l) => l.startsWith(`${series} `));
  return line === undefined ? undefined : Number(line.slice(series.length + 1));
}

const HELLO = {
  id: 'hello',
  type: 'notify',
  params: { channel: 'chat', to: '#ops', message: 'hi' },
} as const;

async function trigger(
  nodes: WorkflowDefinition['nodes'] = [HELLO],
  maxSteps = 5,
): Promise<string> {
  seq += 1;
  const def: WorkflowDefinition = {
    id: `wf_metrics_${String(seq)}`,
    name: 'Metrics',
    trigger: { type: 'manual' },
    entry: 'hello',
    limits: { max_steps: maxSteps },
    nodes,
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
      traceId: 'c'.repeat(32),
      traceParent: null,
    });
    if (created.kind !== 'created') throw new Error(`trigger refused: ${created.kind}`);
    await r.jobs.enqueue(runId);
    return { ok: true };
  });
  return runId;
}

const ctx: RunHandlerContext = {
  signal: new AbortController().signal,
  log,
  exclusive: (fn) => fn(),
};

describe('worker metrics against Postgres', () => {
  it('REQ-027: a transient failure, its retry and the run end are counted once each', async () => {
    let calls = 0;
    const service = createStepService({
      uow,
      catalog,
      stepCeiling: 1_000,
      // 1 ms base and zero jitter, so the retry is due at once.
      retry: retryPolicy({ httpMaxRetries: 2, retryBaseMs: 1, retryCapMs: 1 }),
      random: () => 0,
      metrics,
      executors: {
        notify: notifyExecutor({
          client: {
            send: () => {
              calls += 1;
              if (calls === 1) {
                return Promise.reject(
                  new UpstreamError('upstream_http', 'transient', 'mock world 503', {
                    status: 503,
                  }),
                );
              }
              return Promise.resolve({
                status: 200,
                body: { delivered: true, notification_id: 'n_1' },
                replayed: false,
              });
            },
          },
          mockWorldUrl: 'http://mock.test',
        }),
      },
    });
    const runId = await trigger();
    expect(await sample('relay_queue_depth{state="ready"}')).toBe(1);

    for (let claim = 0; claim < 3; claim += 1) {
      const lease: Lease | null = await leases.claim();
      if (lease === null) break;
      expect(lease.runId).toBe(runId);
      await service.runHandler(lease, ctx);
    }

    expect(calls).toBe(2);
    expect(
      await sample('relay_step_attempt_failures_total{node_type="notify",class="transient"}'),
    ).toBe(1);
    expect(await sample('relay_step_retries_total{node_type="notify"}')).toBe(1);
    expect(
      await sample('relay_step_duration_seconds_count{node_type="notify",status="failed"}'),
    ).toBe(1);
    expect(
      await sample('relay_step_duration_seconds_count{node_type="notify",status="succeeded"}'),
    ).toBe(1);
    expect(await sample('relay_runs_ended_total{status="succeeded"}')).toBe(1);
    expect(await sample('relay_step_schedule_to_start_seconds_count')).toBe(2);
    expect(await sample('relay_lease_reclaims_total')).toBe(0);
    expect(await sample('relay_queue_depth{state="ready"}')).toBe(0);
  });

  it('REQ-061: a claim of an expired lease counts one reclaim', async () => {
    await trigger();
    const first = await leases.claim();
    expect(first?.reclaimed).toBe(false);
    await db.pool.query(
      `UPDATE jobs SET lease_expires_at = now() - interval '1 second' WHERE state = 'leased'`,
    );
    expect(await sample('relay_queue_depth{state="leased"}')).toBe(1);
    const second = await leases.claim();
    expect(second?.reclaimed).toBe(true);
    expect(await sample('relay_lease_reclaims_total')).toBe(1);
  });

  /** A step service whose notify always gets `respond`'s answer. */
  function serviceWith(respond: () => Promise<OutboundResponse>) {
    return createStepService({
      uow,
      catalog,
      stepCeiling: 1_000,
      retry: retryPolicy({ httpMaxRetries: 0, retryBaseMs: 1, retryCapMs: 1 }),
      metrics,
      executors: {
        notify: notifyExecutor({ client: { send: respond }, mockWorldUrl: 'http://mock.test' }),
      },
    });
  }
  const ok = () =>
    Promise.resolve({
      status: 200,
      body: { delivered: true, notification_id: 'n_1' },
      replayed: false,
    });

  async function runOnce(service: ReturnType<typeof serviceWith>): Promise<void> {
    const lease = await leases.claim();
    if (lease !== null) await service.runHandler(lease, ctx);
  }

  async function ended(): Promise<Record<string, number | undefined>> {
    return {
      succeeded: await sample('relay_runs_ended_total{status="succeeded"}'),
      failed: await sample('relay_runs_ended_total{status="failed"}'),
      cancelled: await sample('relay_runs_ended_total{status="cancelled"}'),
    };
  }

  it('REQ-027: a permanent failure ends the run failed, counted once', async () => {
    await trigger();
    await runOnce(
      serviceWith(() =>
        Promise.reject(new UpstreamError('upstream_http', 'permanent', '400', { status: 400 })),
      ),
    );
    expect(await ended()).toEqual({ succeeded: 0, failed: 1, cancelled: 0 });
  });

  it('REQ-027: the step cap ends the run failed, counted once', async () => {
    // Cycles publish (D-003); the cap is what stops this one.
    await trigger([{ ...HELLO, next: 'hello' }], 2);
    await runOnce(serviceWith(ok));
    expect(await ended()).toEqual({ succeeded: 0, failed: 1, cancelled: 0 });
  });

  it('REQ-027: a cancel seen before the call ends the run cancelled, counted once', async () => {
    const runId = await trigger();
    await db.pool.query('UPDATE runs SET cancel_requested_at = now() WHERE id = $1', [runId]);
    await runOnce(serviceWith(ok));
    expect(await ended()).toEqual({ succeeded: 0, failed: 0, cancelled: 1 });
  });

  it('REQ-027: a run ended by the reclaim cap is counted failed once', async () => {
    const runId = await trigger();
    await db.pool.query('UPDATE runs SET reclaim_count = 10 WHERE id = $1', [runId]);
    await db.pool.query(
      `UPDATE jobs SET state = 'leased', lease_owner = 'gone',
              lease_expires_at = now() - interval '1 second'
        WHERE run_id = $1`,
      [runId],
    );
    expect(await leases.claim()).toBeNull();
    expect(await ended()).toEqual({ succeeded: 0, failed: 1, cancelled: 0 });
    expect(await sample('relay_lease_reclaims_total')).toBe(1);
  });

  it('REQ-209: a send the receiver answered from its idempotency cache counts one replay', async () => {
    await trigger();
    await runOnce(
      serviceWith(() =>
        Promise.resolve({
          status: 200,
          body: { delivered: true, notification_id: 'n_1' },
          replayed: true,
        }),
      ),
    );
    expect(await sample('relay_idempotent_replays_total{node_type="notify"}')).toBe(1);
    expect(await ended()).toEqual({ succeeded: 1, failed: 0, cancelled: 0 });
  });

  it('REQ-209: a reply that breaks output_schema counts per call, and a good one counts nothing', async () => {
    const classify = {
      id: 'hello',
      type: 'ai',
      params: {
        prompt: 'Classify this',
        output_schema: {
          type: 'object',
          properties: { category: { type: 'string' } },
          required: ['category'],
        },
      },
    } as const;
    const aiService = (mode: 'canned' | 'malformed', malformedCalls?: number) =>
      createStepService({
        uow,
        catalog,
        stepCeiling: 1_000,
        retry: retryPolicy({ httpMaxRetries: 0, retryBaseMs: 1, retryCapMs: 1 }),
        metrics,
        executors: {
          ai: aiExecutor({
            provider: new FakeAiProvider(
              mode === 'canned'
                ? { mode }
                : { mode, ...(malformedCalls === undefined ? {} : { malformedCalls }) },
            ),
            model: 'alpha-small',
            maxTokens: 512,
            timeoutMs: 15_000,
          }),
        },
      });

    await trigger([classify]);
    await runOnce(aiService('canned'));
    expect(await sample('relay_ai_schema_failures_total{attempt="1"}')).toBe(0);
    expect(await sample('relay_ai_schema_failures_total{attempt="2"}')).toBe(0);

    await trigger([classify]);
    await runOnce(aiService('malformed'));
    expect(await sample('relay_ai_schema_failures_total{attempt="1"}')).toBe(1);
    expect(await sample('relay_ai_schema_failures_total{attempt="2"}')).toBe(1);
    expect(await ended()).toEqual({ succeeded: 1, failed: 1, cancelled: 0 });

    // The repair saves the step: only the first reply counts, and the run still succeeds.
    await trigger([classify]);
    await runOnce(aiService('malformed', 1));
    expect(await sample('relay_ai_schema_failures_total{attempt="1"}')).toBe(2);
    expect(await sample('relay_ai_schema_failures_total{attempt="2"}')).toBe(1);
    expect(await ended()).toEqual({ succeeded: 2, failed: 1, cancelled: 0 });
  });
});
