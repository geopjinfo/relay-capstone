import { readFileSync } from 'node:fs';
import { pino } from 'pino';
import { z } from 'zod';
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
  UpstreamError,
  type WorkflowDefinition,
} from '@relay/engine';
import { newRunId } from '../../../../test/harness/builders.js';
import { createTestDatabase, type TestDatabase } from '../../../../test/harness/test-db.js';
import { createLogger } from '../../src/observability/logger.js';
import { startTracing, traceDbQuery, type Tracing } from '../../src/observability/tracing.js';
import { createLeaseService, type LeaseService } from '../../src/services/lease-service.js';
import { createStepService } from '../../src/services/step-service.js';
import { spanCollector } from '../support/span-collector.js';

const catalog = loadCatalog(
  JSON.parse(
    readFileSync(new URL('../../../../pack/data/node_catalog.json', import.meta.url), 'utf8'),
  ),
);
const LINE = z.record(z.string(), z.unknown());
const RUN_TRACE_ID = 'd'.repeat(32);
const TRIGGER_SPAN_ID = 'e'.repeat(16);
const TRACE_PARENT = `00-${RUN_TRACE_ID}-${TRIGGER_SPAN_ID}-01`;

const collected = spanCollector();
let tracing: Tracing;
let db: TestDatabase;
let pool: { end(): Promise<void> };
let uow: UnitOfWork<Repositories>;
let leases: LeaseService;

beforeAll(async () => {
  tracing = startTracing({
    enabled: true,
    endpoint: 'http://localhost:4318',
    serviceName: 'relay-worker-test',
    spanProcessor: collected.processor,
  });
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
  uow = createUnitOfWork(createDb(p, { observe: traceDbQuery }), createRepositories);
  leases = createLeaseService(
    uow,
    { owner: 'w-trace', leaseMs: 30_000, heartbeatMs: 5_000, maxReclaims: 10 },
    { log: pino({ level: 'silent' }) },
  );
});
afterAll(async () => {
  await pool.end();
  await db.drop();
  await tracing.shutdown();
});

describe('worker tracing', () => {
  it('REQ-061: each claim is a root span linked to the trigger, with one span per attempt', async () => {
    const lines: Record<string, unknown>[] = [];
    const logger = createLogger(
      { level: 'info', workerId: 'w-trace' },
      { write: (chunk: string) => void lines.push(LINE.parse(JSON.parse(chunk))) },
    );
    let calls = 0;
    const service = createStepService({
      uow,
      catalog,
      stepCeiling: 1_000,
      retry: retryPolicy({ httpMaxRetries: 2, retryBaseMs: 1, retryCapMs: 1 }),
      random: () => 0,
      executors: {
        notify: notifyExecutor({
          client: {
            send: () => {
              calls += 1;
              return calls === 1
                ? Promise.reject(
                    new UpstreamError('upstream_http', 'transient', 'mock world 503', {
                      status: 503,
                    }),
                  )
                : Promise.resolve({
                    status: 200,
                    body: { delivered: true, notification_id: 'n_1' },
                    replayed: true,
                  });
            },
          },
          mockWorldUrl: 'http://mock.test',
        }),
      },
    });
    const def: WorkflowDefinition = {
      id: 'wf_tracing',
      name: 'Tracing',
      trigger: { type: 'manual' },
      entry: 'hello',
      limits: { max_steps: 5 },
      nodes: [
        {
          id: 'hello',
          type: 'notify',
          params: { channel: 'chat', to: '#ops', message: 'customer@example.com wrote in' },
        },
      ],
    };
    const runId = newRunId();
    await uow.transaction(async (r) => {
      await r.workflows.create(def);
      await r.workflows.publish(def.id, def);
      await r.runs.createQueued({
        runId,
        workflowId: def.id,
        snapshot: def,
        workflowVersion: 1,
        triggerType: 'manual',
        input: {},
        traceId: RUN_TRACE_ID,
        traceParent: TRACE_PARENT,
      });
      await r.jobs.enqueue(runId);
      return { ok: true };
    });

    for (let i = 0; i < 2; i += 1) {
      const lease = await leases.claim();
      expect(lease?.runId).toBe(runId);
      if (lease === null) return;
      await service.runHandler(lease, {
        signal: new AbortController().signal,
        log: logger.child({ run_id: runId }),
        exclusive: (fn) => fn(),
      });
    }

    const claims = collected.spans.filter((s) => s.name === 'worker.claim');
    expect(claims).toHaveLength(2);
    for (const claim of claims) {
      // A root of its own trace, pointing back at the trigger span.
      expect(claim.parentSpanContext).toBeUndefined();
      expect(claim.spanContext().traceId).not.toBe(RUN_TRACE_ID);
      expect(claim.links.map((l) => [l.context.traceId, l.context.spanId])).toEqual([
        [RUN_TRACE_ID, TRIGGER_SPAN_ID],
      ]);
    }
    const attempts = collected.spans.filter((s) => s.name === 'step.attempt');
    expect(
      attempts.map((s) => [
        s.attributes['relay.step_seq'],
        s.attributes['relay.attempt'],
        s.attributes['relay.error_class'],
        s.attributes['relay.replayed'],
      ]),
    ).toEqual([
      [1, 1, 'transient', false],
      [1, 2, undefined, true],
    ]);
    for (const [i, attempt] of attempts.entries()) {
      expect(attempt.parentSpanContext?.spanId).toBe(claims[i]?.spanContext().spanId);
    }
    // Logs keep the run's trace_id and add the claim's ids under their own names.
    const committed = lines.find((l) => l['msg'] === 'step committed');
    expect(committed).toMatchObject({
      trace_id: RUN_TRACE_ID,
      otel_trace_id: claims[1]?.spanContext().traceId,
    });
    expect(JSON.stringify(collected.spans.map((s) => s.attributes))).not.toContain('example.com');
  });

  it('REQ-274: the statements of a claim are client spans inside its trace, and the poll that found the job makes none', async () => {
    const service = createStepService({
      uow,
      catalog,
      stepCeiling: 1_000,
      retry: retryPolicy({ httpMaxRetries: 0, retryBaseMs: 1, retryCapMs: 1 }),
      random: () => 0,
      executors: {
        notify: notifyExecutor({
          client: {
            send: () =>
              Promise.resolve({
                status: 200,
                body: { delivered: true, notification_id: 'n_2' },
                replayed: false,
              }),
          },
          mockWorldUrl: 'http://mock.test',
        }),
      },
    });
    const def: WorkflowDefinition = {
      id: 'wf_tracing_db',
      name: 'Tracing db',
      trigger: { type: 'manual' },
      entry: 'hello',
      limits: { max_steps: 5 },
      nodes: [
        {
          id: 'hello',
          type: 'notify',
          params: { channel: 'chat', to: '#ops', message: 'maya@example.com wrote in' },
        },
      ],
    };
    const runId = newRunId();
    await uow.transaction(async (r) => {
      await r.workflows.create(def);
      await r.workflows.publish(def.id, def);
      await r.runs.createQueued({
        runId,
        workflowId: def.id,
        snapshot: def,
        workflowVersion: 1,
        triggerType: 'manual',
        input: { email: 'maya@example.com' },
        traceId: RUN_TRACE_ID,
        traceParent: TRACE_PARENT,
      });
      await r.jobs.enqueue(runId);
      return { ok: true };
    });
    const before = collected.spans.length;
    const lease = await leases.claim();
    expect(lease?.runId).toBe(runId);
    if (lease === null) return;
    await service.runHandler(lease, {
      signal: new AbortController().signal,
      log: pino({ level: 'silent' }),
      exclusive: (fn) => fn(),
    });

    const fresh = collected.spans.slice(before);
    const claim = fresh.find((s) => s.name === 'worker.claim');
    const statements = fresh.filter((s) => s.attributes['db.system.name'] === 'postgresql');
    expect(statements.length).toBeGreaterThan(0);
    for (const st of statements) {
      expect(st.parentSpanContext).toBeDefined();
      expect(st.spanContext().traceId).toBe(claim?.spanContext().traceId);
    }
    expect(statements.map((st) => st.name)).toContain('COMMIT');
    expect(statements.some((st) => st.attributes['db.collection.name'] === 'steps')).toBe(true);
    expect(JSON.stringify(fresh.map((st) => st.attributes))).not.toContain('example.com');
  });
});
