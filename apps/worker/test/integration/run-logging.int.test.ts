import { readFileSync } from 'node:fs';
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
  conditionExecutor,
  loadCatalog,
  notifyExecutor,
  retryPolicy,
  UpstreamError,
  type Lease,
  type NodeExecutor,
  type WorkflowDefinition,
} from '@relay/engine';
import { newRunId } from '../../../../test/harness/builders.js';
import { createTestDatabase, type TestDatabase } from '../../../../test/harness/test-db.js';
import { createLogger, type Logger } from '../../src/observability/logger.js';
import { createLeaseService, type LeaseService } from '../../src/services/lease-service.js';
import { createStepService } from '../../src/services/step-service.js';

const LINE = z.record(z.string(), z.unknown());

const catalog = loadCatalog(
  JSON.parse(
    readFileSync(new URL('../../../../pack/data/node_catalog.json', import.meta.url), 'utf8'),
  ),
);
const TRACE_ID = 'b'.repeat(32);

type Line = Record<string, unknown>;

let db: TestDatabase;
let pool: { end(): Promise<void> };
let uow: UnitOfWork<Repositories>;
let leases: LeaseService;

function capture(): { logger: Logger; lines: Line[]; raw: string[] } {
  const lines: Line[] = [];
  const raw: string[] = [];
  const logger = createLogger(
    { level: 'info', workerId: 'w-log' },
    {
      write: (chunk: string) => {
        raw.push(chunk);
        lines.push(LINE.parse(JSON.parse(chunk)));
      },
    },
  );
  return { logger, lines, raw };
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
    { owner: 'w-log', leaseMs: 30_000, heartbeatMs: 5_000, maxReclaims: 10 },
    { log: capture().logger },
  );
});
afterAll(async () => {
  await pool.end();
  await db.drop();
});

async function trigger(def: WorkflowDefinition): Promise<string> {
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
      traceId: TRACE_ID,
      traceParent: null,
    });
    if (created.kind !== 'created') throw new Error(`trigger refused: ${created.kind}`);
    await r.jobs.enqueue(runId);
    return { ok: true };
  });
  return runId;
}

describe('run logging', () => {
  it('REQ-027: step lines carry run_id, workflow_id, trace_id, step_seq, node and attempt once each', async () => {
    const { logger, lines, raw } = capture();
    const notify = notifyExecutor({
      client: {
        send: () =>
          Promise.resolve({
            status: 200,
            body: { delivered: true, notification_id: 'n_1' },
            replayed: false,
          }),
      },
      mockWorldUrl: 'http://mock.test',
    });
    // An executor that only has the root logger still gets the run's ids from the log context.
    const chatty: NodeExecutor = {
      type: 'notify',
      execute: (planned, ctx) => {
        logger.info('root logger inside a step');
        return notify.execute(planned, ctx);
      },
    };
    const service = createStepService({
      uow,
      catalog,
      stepCeiling: 1_000,
      retry: retryPolicy({ httpMaxRetries: 2, retryBaseMs: 2_000, retryCapMs: 30_000 }),
      executors: { notify: chatty, condition: conditionExecutor },
    });
    const def: WorkflowDefinition = {
      id: 'wf_logging',
      name: 'Logging',
      trigger: { type: 'manual' },
      entry: 'hello',
      limits: { max_steps: 5 },
      nodes: [
        {
          id: 'hello',
          type: 'notify',
          params: { channel: 'chat', to: '#ops', message: 'hi' },
          next: 'check',
        },
        {
          id: 'check',
          type: 'condition',
          params: { left: '1', op: 'equals', right: '1' },
          on_true: 'bye',
          on_false: 'bye',
        },
        { id: 'bye', type: 'notify', params: { channel: 'chat', to: '#ops', message: 'bye' } },
      ],
    };
    const runId = await trigger(def);
    const lease: Lease | null = await leases.claim();
    expect(lease?.runId).toBe(runId);
    if (lease === null) return;
    const log = logger.child({ run_id: runId, lease_version: lease.leaseVersion });
    await service.runHandler(lease, {
      signal: new AbortController().signal,
      log,
      exclusive: (fn) => fn(),
    });

    const steps = lines.filter((l) => l['msg'] === 'step committed');
    expect(steps.map((l) => [l['step_seq'], l['node_id'], l['node_type'], l['attempt']])).toEqual([
      [1, 'hello', 'notify', 1],
      [2, 'check', 'condition', 1],
      [3, 'bye', 'notify', 1],
    ]);
    for (const l of steps) {
      expect(l).toMatchObject({
        run_id: runId,
        workflow_id: 'wf_logging',
        trace_id: TRACE_ID,
        worker_id: 'w-log',
        level: 30,
      });
    }
    expect(lines.find((l) => l['msg'] === 'run ended')).toMatchObject({
      level: 30,
      status: 'succeeded',
      trace_id: TRACE_ID,
    });
    const ambient = lines.filter((l) => l['msg'] === 'root logger inside a step');
    expect(ambient.map((l) => [l['step_seq'], l['trace_id'], l['workflow_id']])).toEqual([
      [1, TRACE_ID, 'wf_logging'],
      [3, TRACE_ID, 'wf_logging'],
    ]);
    // pino writes bindings and mixin fields side by side; a key must never appear twice.
    for (const chunk of raw) {
      for (const key of ['run_id', 'trace_id', 'step_seq', 'workflow_id']) {
        expect(chunk.split(`"${key}":`).length).toBeLessThanOrEqual(2);
      }
    }
  });

  it('REQ-027: a step that fails the run logs one error line with its error code', async () => {
    const { logger, lines } = capture();
    const service = createStepService({
      uow,
      catalog,
      stepCeiling: 1_000,
      retry: retryPolicy({ httpMaxRetries: 2, retryBaseMs: 2_000, retryCapMs: 30_000 }),
      executors: {
        notify: notifyExecutor({
          client: {
            send: () =>
              Promise.reject(
                new UpstreamError('upstream_http', 'permanent', 'mock world 400', { status: 400 }),
              ),
          },
          mockWorldUrl: 'http://mock.test',
        }),
      },
    });
    const runId = await trigger({
      id: 'wf_logging_fail',
      name: 'Logging failure',
      trigger: { type: 'manual' },
      entry: 'hello',
      limits: { max_steps: 5 },
      nodes: [
        { id: 'hello', type: 'notify', params: { channel: 'chat', to: '#ops', message: 'hi' } },
      ],
    });
    const lease = await leases.claim();
    expect(lease?.runId).toBe(runId);
    if (lease === null) return;
    await service.runHandler(lease, {
      signal: new AbortController().signal,
      log: logger.child({ run_id: runId }),
      exclusive: (fn) => fn(),
    });
    const errors = lines.filter((l) => l['level'] === 50);
    expect(errors).toHaveLength(1);
    expect(errors[0]).toMatchObject({
      msg: 'run ended',
      status: 'failed',
      error_code: 'upstream_http',
      step_seq: 1,
      trace_id: TRACE_ID,
    });
  });
});
