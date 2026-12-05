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
  createMatchInputExecutor,
  loadCatalogs,
  retryPolicy,
  validateDefinition,
  type NodeExecutor,
  type WorkflowDefinition,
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

function service(matchInput: NodeExecutor = createMatchInputExecutor()) {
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
      match_input: matchInput,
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

const routing = {
  cases: [
    { route: 'order', schema: { type: 'object', required: ['order_id'] } },
    { route: 'question', schema: { type: 'object', required: ['text'] } },
  ],
};

function definition(fallback?: string): WorkflowDefinition {
  seq += 1;
  return {
    id: `wf_route_${String(seq)}`,
    name: 'Routing step test',
    trigger: { type: 'manual' },
    entry: 'shape',
    limits: { max_steps: 10 },
    nodes: [
      {
        id: 'shape',
        type: 'match_input',
        params: {
          value: '{{trigger.body}}',
          routing: fallback === undefined ? routing : { ...routing, default: fallback },
        },
        next: 'is_order',
      },
      {
        id: 'is_order',
        type: 'condition',
        params: { left: '{{nodes.shape.output.route}}', op: 'equals', right: 'order' },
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

async function runOnce(runId: string, matchInput?: NodeExecutor): Promise<void> {
  const lease = await leases.claim();
  if (lease?.runId !== runId) throw new Error('claimed the wrong run');
  await service(matchInput).runHandler(lease, ctx());
}

async function state(runId: string) {
  const run = await db.pool.query<{
    status: string;
    steps_executed: number;
    error: { code: string } | null;
  }>('SELECT status, steps_executed, error FROM runs WHERE id = $1', [runId]);
  const steps = await db.pool.query<{
    step_seq: number;
    node_id: string;
    status: string;
    idempotency_key: string | null;
    output: unknown;
  }>(
    'SELECT step_seq, node_id, status, idempotency_key, output FROM steps WHERE run_id = $1 ORDER BY step_seq',
    [runId],
  );
  return { run: run.rows[0], steps: steps.rows };
}

describe('match_input in the worker (REQ-623)', () => {
  it('REQ-623: only a worker declaring match_input_step claims a run that holds a match_input step', async () => {
    const runId = await queue(definition('other'), { text: 'hi' });
    const required = await db.pool.query<{ required_features: string[] }>(
      'SELECT required_features FROM runs WHERE id = $1',
      [runId],
    );
    expect(required.rows[0]?.required_features).toEqual(['match_input_step']);
    expect(await plain.claim()).toBeNull();
    expect((await leases.claim())?.runId).toBe(runId);
  });

  it('REQ-623: routes each input on its shape, and a condition branches on the route', async () => {
    const def = definition('other');
    const results = [];
    for (const body of [{ order_id: 'o_7', text: 'where?' }, { text: 'hi' }, { image: 'x.png' }]) {
      const runId = await queue({ ...def, id: `${def.id}_${String(results.length)}` }, body);
      await runOnce(runId);
      results.push(await state(runId));
    }
    for (const r of results) expect(r.run?.status).toBe('succeeded');
    expect(results.map((r) => r.steps[0]?.output)).toEqual([
      { route: 'order', matched: true, case_index: 0 },
      { route: 'question', matched: true, case_index: 1 },
      { route: 'other', matched: false, case_index: null },
    ]);
    // Not a side effect, so no step key is written for it.
    expect(results[0]?.steps[0]?.idempotency_key).toBeNull();
    expect(results.map((r) => r.steps[1]?.output)).toEqual([
      expect.objectContaining({ result: true }),
      expect.objectContaining({ result: false }),
      expect.objectContaining({ result: false }),
    ]);
  });

  it('REQ-623: no match and no default fails the run with no_route_matched, with no retry', async () => {
    const runId = await queue(definition(), { image: 'x.png' });
    await runOnce(runId);
    const s = await state(runId);
    expect(s.run).toMatchObject({ status: 'failed', error: { code: 'no_route_matched' } });
    expect(s.steps.map((r) => [r.node_id, r.status])).toEqual([['shape', 'failed']]);
  });

  it('REQ-623: a worker killed after routing but before its checkpoint leaves no row; the reclaim routes once', async () => {
    const runId = await queue(definition('other'), { order_id: 'o_9' });
    const real = createMatchInputExecutor();
    const dying: NodeExecutor = {
      type: 'match_input',
      execute: async (step, c) => {
        await real.execute(step, c);
        throw new Error('worker killed before the checkpoint');
      },
    };
    await expect(runOnce(runId, dying)).rejects.toThrow('worker killed before the checkpoint');
    expect((await state(runId)).steps).toEqual([]);
    await db.pool.query(
      `UPDATE jobs SET lease_expires_at = now() - interval '1 second' WHERE run_id = $1`,
      [runId],
    );
    await runOnce(runId);
    const s = await state(runId);
    expect(s.run).toMatchObject({ status: 'succeeded', steps_executed: 2 });
    expect(s.steps.map((r) => [r.step_seq, r.node_id, r.output])).toEqual([
      [1, 'shape', { route: 'order', matched: true, case_index: 0 }],
      [2, 'is_order', expect.objectContaining({ result: true })],
    ]);
  });
});
