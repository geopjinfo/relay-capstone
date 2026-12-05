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
  codeExecutor,
  conditionExecutor,
  loadCatalogs,
  retryPolicy,
  validateDefinition,
  type WorkflowDefinition,
} from '@relay/engine';
import { newRunId } from '../../../../test/harness/builders.js';
import { createTestDatabase, type TestDatabase } from '../../../../test/harness/test-db.js';
import type { RunHandlerContext } from '../../src/services/run-handler.js';
import { sandboxCodeRunner } from '@relay/code-sandbox';
import { declaredFeatures } from '../../src/compose.js';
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
let plain: LeaseService;
let seq = 0;

const ctx = (): RunHandlerContext => ({
  signal: new AbortController().signal,
  log,
  exclusive: (fn) => fn(),
});

function service() {
  return createStepService({
    enforceLimits: false,
    uow,
    catalog: catalogs.pack,
    extension: catalogs.extension,
    stepCeiling: 1_000,
    retry: retryPolicy({ httpMaxRetries: 0, retryBaseMs: 2_000, retryCapMs: 30_000 }),
    random: () => 0.5,
    executors: {
      condition: conditionExecutor,
      code: codeExecutor({ runner: sandboxCodeRunner }),
    },
  });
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
    {
      owner: 'w1',
      leaseMs: 30_000,
      heartbeatMs: 5_000,
      maxReclaims: 10,
      features: declaredFeatures({
        secrets: false,
        enforceLimits: false,
        extensionNodeTypes: ['code'],
      }),
    },
    { log },
  );
  plain = createLeaseService(
    uow,
    {
      owner: 'w0',
      leaseMs: 30_000,
      heartbeatMs: 5_000,
      maxReclaims: 10,
      features: declaredFeatures({ secrets: false, enforceLimits: false }),
    },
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

const outputSchema = {
  type: 'object',
  properties: { total: { type: 'integer' }, at: { type: 'number' } },
  required: ['total'],
};

function definition(code: Record<string, unknown>): WorkflowDefinition {
  seq += 1;
  return {
    id: `wf_code_${String(seq)}`,
    name: 'Code step test',
    trigger: { type: 'manual' },
    entry: 'count',
    limits: { max_steps: 10 },
    nodes: [
      {
        id: 'count',
        type: 'code',
        params: {
          language: 'typescript',
          input: { items: '{{trigger.body.items}}' },
          output_schema: outputSchema,
          ...code,
        },
        next: 'check',
      },
      {
        id: 'check',
        type: 'condition',
        params: { left: '{{nodes.count.output.total}}', op: 'greater_than', right: '2' },
        on_true: null,
        on_false: null,
      },
    ],
  };
}

async function queue(def: WorkflowDefinition, input: Record<string, unknown>): Promise<string> {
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

async function runToEnd(def: WorkflowDefinition, input: Record<string, unknown>) {
  const runId = await queue(def, input);
  const lease = await leases.claim();
  if (lease?.runId !== runId) throw new Error('claimed the wrong run');
  await service().runHandler(lease, ctx());
  const run = await db.pool.query<{
    status: string;
    created_at: Date;
    error: { code: string; message: string } | null;
  }>('SELECT status, created_at, error FROM runs WHERE id = $1', [runId]);
  const steps = await db.pool.query<{
    node_id: string;
    status: string;
    output: unknown;
    error: { code: string; message: string; body?: { reason?: string } } | null;
  }>('SELECT node_id, status, output, error FROM steps WHERE run_id = $1 ORDER BY step_seq', [
    runId,
  ]);
  return { run: run.rows[0], steps: steps.rows };
}

describe('code step in the worker', () => {
  it('REQ-497: only a worker declaring code_step claims a run that holds a code step', async () => {
    const runId = await queue(definition({ source: 'return { total: 1 };' }), {});
    const required = await db.pool.query<{ required_features: string[] }>(
      'SELECT required_features FROM runs WHERE id = $1',
      [runId],
    );
    expect(required.rows[0]?.required_features).toEqual(['code_step']);
    expect(await plain.claim()).toBeNull();
    expect((await leases.claim())?.runId).toBe(runId);
  });

  it('REQ-497: runs TypeScript in the sandbox and hands typed output to the next node', async () => {
    const { run, steps } = await runToEnd(
      definition({ source: 'return { total: (input.items as number[]).length };' }),
      { items: [1, 2, 3] },
    );
    expect(run?.status).toBe('succeeded');
    expect(steps.map((s) => [s.node_id, s.status])).toEqual([
      ['count', 'succeeded'],
      ['check', 'succeeded'],
    ]);
    expect(steps[0]?.output).toEqual({ total: 3 });
    expect(steps[1]?.output).toMatchObject({ result: true });
  });

  it('REQ-497: a throwing step fails the run with code_error and no retry', async () => {
    const { run, steps } = await runToEnd(definition({ source: 'throw new Error("bad row");' }), {
      items: [],
    });
    expect(run?.status).toBe('failed');
    expect(run?.error?.code).toBe('code_error');
    expect(steps).toHaveLength(1);
    expect(steps[0]?.status).toBe('failed');
    expect(steps[0]?.error?.message).toContain('bad row');
  });

  it('REQ-497: a seeded step reads the run creation time as its clock', async () => {
    const { run, steps } = await runToEnd(
      definition({
        clock: 'seeded',
        source: 'return { total: (input.items as number[]).length, at: Date.now() };',
      }),
      { items: [1] },
    );
    expect(run?.status).toBe('succeeded');
    expect(steps[0]?.output).toEqual({ total: 1, at: run?.created_at.getTime() });
  });
});
