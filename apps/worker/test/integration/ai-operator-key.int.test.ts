import { pino } from 'pino';
import { readFileSync } from 'node:fs';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { RUN_KEY_SEAL_NAME } from '@relay/contract';
import { createLocalSecretCipher } from '@relay/clients';
import {
  createAiRunKeyRepository,
  createDb,
  createOperatorAiKeyGrants,
  createPool,
  createRepositories,
  createSecretReader,
  createSecretRepository,
  createUnitOfWork,
  type Repositories,
  type UnitOfWork,
} from '@relay/db';
import {
  aiExecutor,
  loadCatalog,
  retryPolicy,
  validateDefinition,
  type AiProvider,
  type AiRequest,
  type AiResponse,
  type Lease,
  type WorkflowDefinition,
} from '@relay/engine';
import { newRunId } from '../../../../test/harness/builders.js';
import { createTestDatabase, type TestDatabase } from '../../../../test/harness/test-db.js';
import type { RunHandlerContext } from '../../src/services/run-handler.js';
import { createAiKeyPolicy, withOrgRoutes } from '../../src/services/ai-key-policy.js';
import { createLeaseService, type LeaseService } from '../../src/services/lease-service.js';
import { createRunKeyResolver } from '../../src/services/run-key-resolver.js';
import { createStepService } from '../../src/services/step-service.js';

const catalog = loadCatalog(
  JSON.parse(
    readFileSync(new URL('../../../../pack/data/node_catalog.json', import.meta.url), 'utf8'),
  ),
);
const log = pino({ level: 'silent' });
const KEK = Buffer.alloc(32, 7);
const WS = 'ws_default';
const RUN_KEY = 'prk_run_key_placeholder';
const schema = {
  type: 'object',
  properties: { category: { type: 'string', enum: ['refund', 'question'] } },
  required: ['category'],
  additionalProperties: false,
};

let db: TestDatabase;
let pool: { end(): Promise<void> };
let uow: UnitOfWork<Repositories>;
let leases: LeaseService;
let kysely: ReturnType<typeof createDb>;
let seq = 0;

/**
 * A model that answers every call validly and, unless `unpriced`, says what it charged. Each call
 * counts the run's budget holds as they stand while it runs.
 */
class Model implements AiProvider {
  readonly requests: AiRequest[] = [];
  readonly holdsDuringCall: number[] = [];
  constructor(private readonly unpriced = false) {}
  async complete(req: AiRequest): Promise<AiResponse> {
    this.requests.push(req);
    const holds = await db.pool.query<{ n: number }>(
      'SELECT count(*)::int AS n FROM ai_budget_holds',
    );
    this.holdsDuringCall.push(holds.rows[0]?.n ?? -1);
    return {
      text: '{"category":"refund"}',
      usage: { prompt: 3, completion: 2 },
      model: 'alpha-small',
      finishReason: 'stop',
      ...(this.unpriced ? {} : { meta: { 'x-prism-cost-usd': '0.000040' } }),
    };
  }
}

const AI_BUDGETS = { model: 'alpha-small', maxTokens: 256, timeoutMs: 15_000 };

/**
 * Prices alpha-small and caps the workflow at 1 micro, below any hold priced at that model, so
 * a step that got as far as a hold would fail ai_budget_exceeded.
 */
async function tinyBudget(workflowId: string): Promise<void> {
  await db.pool.query(
    `INSERT INTO ai_prices (model, effective_from, input_per_million_micros, output_per_million_micros, source)
     VALUES ('alpha-small', now() - interval '1 day', 1000000, 1000000, 'test')
     ON CONFLICT DO NOTHING`,
  );
  await db.pool.query(
    `INSERT INTO ai_budgets (workspace_id, scope, workflow_id, limit_micros)
     VALUES ('ws_default', 'workflow', $1, 1)`,
    [workflowId],
  );
}

/**
 * A multi-mode step service; `multi: false` is single mode, which builds no key policy. `org`
 * routes org_default's model steps to it (REQ-719 part three), with the plan's AI spend cap on.
 */
function service(
  operator: AiProvider,
  opts: { multi: boolean; mock?: AiProvider; budgets?: boolean; org?: AiProvider },
) {
  const policy = createAiKeyPolicy({
    grants: createOperatorAiKeyGrants(kysely),
    mock: opts.mock ?? null,
  });
  return createStepService({
    uow,
    catalog,
    stepCeiling: 1_000,
    retry: retryPolicy({ httpMaxRetries: 2, retryBaseMs: 2_000, retryCapMs: 30_000 }),
    random: () => 0.5,
    executors: {
      ai: aiExecutor({
        provider: operator,
        model: 'alpha-small',
        maxTokens: 256,
        timeoutMs: 15_000,
      }),
    },
    costLedger: true,
    ...(opts.budgets === true ? { aiBudgets: AI_BUDGETS } : {}),
    runKeys: createRunKeyResolver({
      uow: createUnitOfWork(kysely, (ex) => ({
        secretReads: createSecretReader(ex),
        runKeyReads: (workspaceId: string) => createAiRunKeyRepository(ex, { workspaceId }),
      })),
      cipher: createLocalSecretCipher(KEK),
    }),
    ...(opts.multi && opts.org === undefined ? { aiKeys: policy } : {}),
    ...(opts.org === undefined
      ? {}
      : {
          planAiSpend: AI_BUDGETS,
          aiKeys: withOrgRoutes({
            routes: new Map([['org_default', opts.org]]),
            orgOf: () => 'org_default',
            next: policy,
          }),
        }),
  });
}

const ctx = (): RunHandlerContext => ({
  signal: new AbortController().signal,
  log,
  exclusive: (fn) => fn(),
});

async function storeRunKey(): Promise<void> {
  const cipher = createLocalSecretCipher(KEK);
  const secrets = createUnitOfWork(kysely, (ex) => ({
    secrets: createSecretRepository(ex, { workspaceId: WS }),
  }));
  const dataKey = await secrets.transaction(async ({ secrets: repo }) => {
    const stored = await repo.lockKey();
    if (stored !== null) return { ok: true, key: await cipher.unwrap(WS, stored) };
    const made = await cipher.newKey(WS);
    await repo.createKey(made.wrapped);
    return { ok: true, key: made.dataKey };
  });
  const sealed = cipher.seal(
    dataKey.key,
    { workspaceId: WS, name: RUN_KEY_SEAL_NAME, version: 1 },
    RUN_KEY,
  );
  await db.pool.query(
    `INSERT INTO ai_run_keys (workspace_id, key_id, ciphertext, generation, minted_at)
     VALUES ($1, $2, $3, 1, now())`,
    [WS, `run:${WS}`, sealed],
  );
}

function workflow(routed: boolean): WorkflowDefinition {
  seq += 1;
  const def: WorkflowDefinition = {
    id: `wf_keys_${String(seq)}`,
    name: 'Keys',
    trigger: { type: 'manual' },
    entry: 'first',
    limits: { max_steps: 5 },
    ...(routed ? { ai_routes: { first: 'smart' } } : {}),
    nodes: [
      { id: 'first', type: 'ai', params: { prompt: 'Sort it', output_schema: schema }, next: null },
    ],
  };
  const checked = validateDefinition(def, catalog, { aiRoutes: routed });
  if (!checked.ok) throw new Error(JSON.stringify(checked.errors));
  return def;
}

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
      traceId: 'b'.repeat(32),
      traceParent: null,
    });
    if (created.kind !== 'created') throw new Error(created.kind);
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

async function outcome(runId: string) {
  const run = await db.pool.query<{ status: string; error: { code: string } | null }>(
    'SELECT status, error FROM runs WHERE id = $1',
    [runId],
  );
  const ledger = await db.pool.query<{ operator_key: boolean; cost_micros: string }>(
    'SELECT operator_key, cost_micros::text FROM ai_cost_ledger WHERE run_id = $1 ORDER BY call_no',
    [runId],
  );
  return { ...run.rows[0], ledger: ledger.rows };
}

const grant = (on: boolean) =>
  db.pool.query(`UPDATE org_plans SET limits = $1 WHERE org_id = 'org_default'`, [
    on ? { operator_ai_key: true } : {},
  ]);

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
  kysely = createDb(p);
  uow = createUnitOfWork(kysely, createRepositories);
  leases = createLeaseService(
    uow,
    { owner: 'w1', leaseMs: 30_000, heartbeatMs: 5_000, maxReclaims: 10, features: ['ai_routes'] },
    { log },
  );
});
beforeEach(async () => {
  await db.pool.query(
    `UPDATE jobs SET state = 'done', lease_owner = NULL, lease_expires_at = NULL`,
  );
  await db.pool.query('DELETE FROM ai_run_keys');
  await db.pool.query('DELETE FROM ai_budgets');
  await db.pool.query('DELETE FROM ai_budget_holds');
  await grant(false);
});
afterAll(async () => {
  await pool.end();
  await db.drop();
});

describe('multi-mode AI keys (REQ-754)', () => {
  it("REQ-754: without the plan's grant or a mock, an unrouted ai step fails ai_key_required and nothing is called", async () => {
    const operator = new Model();
    const runId = await trigger(workflow(false));
    await service(operator, { multi: true }).runHandler(await claim(runId), ctx());
    expect(operator.requests).toEqual([]);
    expect(await outcome(runId)).toMatchObject({
      status: 'failed',
      error: { code: 'ai_key_required' },
      ledger: [],
    });
  });

  it("REQ-754: with the plan's grant the step runs on the operator's key and its spend is booked as operator-key spend", async () => {
    await grant(true);
    const operator = new Model();
    const runId = await trigger(workflow(false));
    await service(operator, { multi: true }).runHandler(await claim(runId), ctx());
    expect(operator.requests).toHaveLength(1);
    expect(await outcome(runId)).toMatchObject({
      status: 'succeeded',
      ledger: [{ operator_key: true, cost_micros: '40' }],
    });
  });

  it("REQ-754: without the grant, a worker with a tenant mock runs the step on it, never on the operator's key", async () => {
    const operator = new Model();
    const mock = new Model();
    const runId = await trigger(workflow(false));
    await service(operator, { multi: true, mock }).runHandler(await claim(runId), ctx());
    expect(operator.requests).toEqual([]);
    expect(mock.requests).toHaveLength(1);
    // A mock call spends nothing, so it is not booked (D-2186).
    expect(await outcome(runId)).toMatchObject({ status: 'succeeded', ledger: [] });
  });

  it('REQ-754: a tenant-mock call with no cost header is booked as no AI spend and takes no budget hold, even with its model priced', async () => {
    const operator = new Model();
    const mock = new Model(true);
    const def = workflow(false);
    await tinyBudget(def.id);
    const runId = await trigger(def);
    await service(operator, { multi: true, mock, budgets: true }).runHandler(
      await claim(runId),
      ctx(),
    );
    expect(operator.requests).toEqual([]);
    expect(mock.holdsDuringCall).toEqual([0]);
    expect(await outcome(runId)).toMatchObject({ status: 'succeeded', ledger: [] });
    const spend = await db.pool.query<{ micros: string }>(
      `SELECT coalesce(sum(cost_micros), 0)::text AS micros FROM ai_cost_ledger WHERE run_id = $1`,
      [runId],
    );
    expect(spend.rows[0]?.micros).toBe('0');
  });

  it("REQ-754: a step on the operator's key is still held at the operator's model, so a budget below that hold stops it", async () => {
    await grant(true);
    const operator = new Model();
    const def = workflow(false);
    await tinyBudget(def.id);
    const runId = await trigger(def);
    await service(operator, { multi: true, budgets: true }).runHandler(await claim(runId), ctx());
    expect(operator.requests).toEqual([]);
    expect(await outcome(runId)).toMatchObject({
      status: 'failed',
      error: { code: 'ai_budget_exceeded' },
    });
  });

  it('REQ-754: a refused step fails ai_key_required before any budget hold, even when the hold would not fit', async () => {
    const operator = new Model();
    const def = workflow(false);
    await tinyBudget(def.id);
    const runId = await trigger(def);
    await service(operator, { multi: true, budgets: true }).runHandler(await claim(runId), ctx());
    expect(operator.requests).toEqual([]);
    expect(await outcome(runId)).toMatchObject({
      status: 'failed',
      error: { code: 'ai_key_required' },
      ledger: [],
    });
  });

  it("REQ-754: a routed step runs on the workspace's own key whatever the plan says, and is not operator-key spend", async () => {
    await storeRunKey();
    const gateway = new Model();
    const runId = await trigger(workflow(true));
    await service(gateway, { multi: true }).runHandler(await claim(runId), ctx());
    expect(gateway.requests.map((r) => r.route?.apiKey)).toEqual([RUN_KEY]);
    expect(await outcome(runId)).toMatchObject({
      status: 'succeeded',
      ledger: [{ operator_key: false }],
    });
  });

  it("REQ-754: single mode runs every step on the install's key as before, never reading a plan", async () => {
    const operator = new Model();
    const runId = await trigger(workflow(false));
    await service(operator, { multi: false }).runHandler(await claim(runId), ctx());
    expect(operator.requests).toHaveLength(1);
    expect(await outcome(runId)).toMatchObject({
      status: 'succeeded',
      ledger: [{ operator_key: false }],
    });
  });

  it("REQ-719: a routed org's step runs on its own model past the grant, a spent plan cap and a 1-micro budget, holding and booking nothing", async () => {
    await db.pool.query(`UPDATE org_plans SET limits = $1 WHERE org_id = 'org_default'`, [
      { operator_ai_key: true, ai_spend_micros_per_month: 0 },
    ]);
    const operator = new Model();
    const org = new Model();
    const def = workflow(false);
    await tinyBudget(def.id);
    const runId = await trigger(def);
    await service(operator, { multi: true, budgets: true, org }).runHandler(
      await claim(runId),
      ctx(),
    );
    expect(operator.requests).toEqual([]);
    expect(org.holdsDuringCall).toEqual([0]);
    expect(await outcome(runId)).toMatchObject({ status: 'succeeded', ledger: [] });
    const usage = await db.pool.query('SELECT 1 FROM ai_operator_usage');
    expect(usage.rowCount).toBe(0);
  });

  it("REQ-719: a routed org's step on the workspace's own ai_routes key still runs on that key, never on the org's model", async () => {
    await storeRunKey();
    const gateway = new Model();
    const org = new Model();
    const runId = await trigger(workflow(true));
    await service(gateway, { multi: true, org }).runHandler(await claim(runId), ctx());
    expect(gateway.requests.map((r) => r.route?.apiKey)).toEqual([RUN_KEY]);
    expect(org.requests).toEqual([]);
    expect(await outcome(runId)).toMatchObject({
      status: 'succeeded',
      ledger: [{ operator_key: false }],
    });
  });
});
