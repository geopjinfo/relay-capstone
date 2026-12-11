import { pino } from 'pino';
import { readFileSync } from 'node:fs';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { RUN_KEY_SEAL_NAME } from '@relay/contract';
import { createLocalSecretCipher } from '@relay/clients';
import {
  createAiRunKeyRepository,
  createDb,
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
  SecretsUnavailableError,
  nodeModelKey,
  type Lease,
  type NodeModels,
  type SecretCipher,
  type WorkflowDefinition,
} from '@relay/engine';
import { newRunId } from '../../../../test/harness/builders.js';
import { createTestDatabase, type TestDatabase } from '../../../../test/harness/test-db.js';
import type { RunHandlerContext } from '../../src/services/run-handler.js';
import { createLeaseService, type LeaseService } from '../../src/services/lease-service.js';
import { createRunKeyResolver } from '../../src/services/run-key-resolver.js';
import type { AiBudgetHolds } from '../../src/services/budget-hold.js';
import { createStepService } from '../../src/services/step-service.js';

const catalog = loadCatalog(
  JSON.parse(
    readFileSync(new URL('../../../../pack/data/node_catalog.json', import.meta.url), 'utf8'),
  ),
);
const log = pino({ level: 'silent' });
const KEK = Buffer.alloc(32, 5);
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

/** Answers every call with a valid reply and the route version the gateway would send. */
class Gateway implements AiProvider {
  readonly requests: AiRequest[] = [];
  constructor(
    private readonly version: string,
    private readonly text = '{"category":"refund"}',
    private readonly meta: Readonly<Record<string, string>> = {},
  ) {}
  complete(req: AiRequest): Promise<AiResponse> {
    this.requests.push(req);
    return Promise.resolve({
      text: this.text,
      usage: { prompt: 3, completion: 2 },
      model: 'vendor/chat',
      finishReason: 'stop',
      meta: { 'x-prism-route-version': this.version, ...this.meta },
    });
  }
}

function service(
  provider: AiProvider,
  cipher: SecretCipher = createLocalSecretCipher(KEK),
  withRunKeys = true,
  extra: { readonly nodeModels?: NodeModels; readonly aiBudgets?: AiBudgetHolds } = {},
) {
  return createStepService({
    uow,
    catalog,
    stepCeiling: 1_000,
    retry: retryPolicy({ httpMaxRetries: 2, retryBaseMs: 2_000, retryCapMs: 30_000 }),
    random: () => 0.5,
    executors: {
      ai: aiExecutor({
        provider,
        model: 'alpha-small',
        maxTokens: 256,
        timeoutMs: 15_000,
        ...(extra.nodeModels === undefined ? {} : { allowedModels: extra.nodeModels.allowed }),
      }),
    },
    ...(withRunKeys ? { runKeys: resolver(cipher) } : {}),
    ...(extra.nodeModels === undefined ? {} : { nodeModels: extra.nodeModels }),
    ...(extra.aiBudgets === undefined ? {} : { aiBudgets: extra.aiBudgets, costLedger: true }),
  });
}

function resolver(cipher: SecretCipher) {
  return createRunKeyResolver({
    uow: createUnitOfWork(kysely, (ex) => ({
      secretReads: createSecretReader(ex),
      runKeyReads: (workspaceId: string) => createAiRunKeyRepository(ex, { workspaceId }),
    })),
    cipher,
  });
}

const ctx = (): RunHandlerContext => ({
  signal: new AbortController().signal,
  log,
  exclusive: (fn) => fn(),
});

/** Stores the workspace's run key as the api's mint does, sealed for `generation`. */
async function storeRunKey(generation: number, sealedFor = generation): Promise<void> {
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
    { workspaceId: WS, name: RUN_KEY_SEAL_NAME, version: sealedFor },
    RUN_KEY,
  );
  await db.pool.query(
    `INSERT INTO ai_run_keys (workspace_id, key_id, ciphertext, generation, minted_at)
     VALUES ($1, $2, $3, $4, now())`,
    [WS, `run:${WS}`, sealed, generation],
  );
}

function routed(): WorkflowDefinition {
  seq += 1;
  const def: WorkflowDefinition = {
    id: `wf_routed_${String(seq)}`,
    name: 'Routed',
    trigger: { type: 'manual' },
    entry: 'first',
    limits: { max_steps: 5 },
    ai_routes: { first: 'smart', second: 'smart' },
    nodes: [
      {
        id: 'first',
        type: 'ai',
        params: { prompt: 'Sort it', output_schema: schema },
        next: 'second',
      },
      { id: 'second', type: 'ai', params: { prompt: 'Again', output_schema: schema }, next: null },
    ],
  };
  const checked = validateDefinition(def, catalog, { aiRoutes: true });
  if (!checked.ok) throw new Error(JSON.stringify(checked.errors));
  return def;
}

/** A one-node routed workflow that opts in to the exact-match cache (D-1774, D-1776). */
function cachedRouted(): WorkflowDefinition {
  seq += 1;
  const def: WorkflowDefinition = {
    id: `wf_routed_cached_${String(seq)}`,
    name: 'Routed cached',
    trigger: { type: 'manual' },
    entry: 'first',
    limits: { max_steps: 5 },
    ai_routes: { first: 'smart' },
    ai_cache: true,
    nodes: [
      { id: 'first', type: 'ai', params: { prompt: 'Sort it', output_schema: schema }, next: null },
    ],
  };
  const checked = validateDefinition(def, catalog, { aiRoutes: true, aiCache: true });
  if (!checked.ok) throw new Error(JSON.stringify(checked.errors));
  return def;
}

const cacheLeases = () =>
  createLeaseService(
    uow,
    {
      owner: 'w1',
      leaseMs: 30_000,
      heartbeatMs: 5_000,
      maxReclaims: 10,
      features: ['ai_routes', 'ai_cache'],
    },
    { log },
  );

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
      traceId: 'a'.repeat(32),
      traceParent: null,
    });
    if (created.kind !== 'created') throw new Error(created.kind);
    await r.jobs.enqueue(runId);
    return { ok: true };
  });
  return runId;
}

async function claim(runId: string, from: LeaseService = leases): Promise<Lease> {
  const lease = await from.claim();
  if (lease?.runId !== runId) throw new Error('claimed the wrong run');
  return lease;
}

async function runOf(runId: string) {
  const res = await db.pool.query<{
    status: string;
    route_pins: Record<string, number>;
    error: { code: string } | null;
    stored: string;
  }>(
    `SELECT r.status, r.route_pins, r.error,
            concat(r::text, (SELECT string_agg(s::text, '') FROM steps s WHERE s.run_id = r.id)) AS stored
       FROM runs r WHERE r.id = $1`,
    [runId],
  );
  return res.rows[0];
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
});
afterAll(async () => {
  await pool.end();
  await db.drop();
});

describe('routed ai steps (REQ-416 part three)', () => {
  it('REQ-416: a routed step calls the route with the run key, pins the first version, and later calls send it', async () => {
    await storeRunKey(1);
    const gateway = new Gateway('3');
    const runId = await trigger(routed());
    await service(gateway).runHandler(await claim(runId), ctx());
    expect(gateway.requests.map((r) => ({ model: r.model, route: r.route }))).toEqual([
      { model: 'smart', route: { name: 'smart', apiKey: RUN_KEY } },
      { model: 'smart', route: { name: 'smart', apiKey: RUN_KEY, version: 3 } },
    ]);
    const run = await runOf(runId);
    expect(run).toMatchObject({ status: 'succeeded', route_pins: { smart: 3 } });
    // The key goes out on the call only: no run or step row keeps it.
    expect(run?.stored).not.toContain(RUN_KEY);
  });

  it('REQ-422: in an ai_cache workflow a routed first call asks with its workspace, never a repair, and a workflow without ai_cache never asks', async () => {
    await storeRunKey(1);
    const asked = new Gateway('3', 'not json');
    const runId = await trigger(cachedRouted());
    await service(asked).runHandler(await claim(runId, cacheLeases()), ctx());
    // The first call asks; the repair after the bad answer never does.
    expect(
      asked.requests.map((r) => [r.route?.name, r.callPhase, r.cacheAllowed, r.cacheScope]),
    ).toEqual([
      ['smart', 'first', true, WS],
      ['smart', 'repair', undefined, undefined],
    ]);
    const plain = new Gateway('3');
    const plainRun = await trigger(routed());
    await service(plain).runHandler(await claim(plainRun), ctx());
    expect(plain.requests).toHaveLength(2);
    expect(plain.requests.some((r) => 'cacheAllowed' in r || 'cacheScope' in r)).toBe(false);
  });

  it('REQ-422: a routed call the gateway answers from its cache books cost 0 in the ledger, with its tokens', async () => {
    await storeRunKey(1);
    const hit = new Gateway('3', '{"category":"refund"}', {
      'x-prism-cache': 'hit',
      'x-prism-cost-usd': '0.000000',
    });
    const miss = new Gateway('3', '{"category":"refund"}', {
      'x-prism-cache': 'miss',
      'x-prism-cost-usd': '0.000010',
    });
    const budgets = { aiBudgets: { model: 'alpha-small', maxTokens: 256, timeoutMs: 15_000 } };
    const booked = async (gateway: Gateway) => {
      const runId = await trigger(cachedRouted());
      await service(gateway, undefined, true, budgets).runHandler(
        await claim(runId, cacheLeases()),
        ctx(),
      );
      expect((await runOf(runId))?.status).toBe('succeeded');
      const rows = await db.pool.query<{
        cost_micros: string;
        prompt_tokens: number;
        completion_tokens: number;
        cache_hit: boolean;
      }>(
        `SELECT cost_micros::text, prompt_tokens, completion_tokens, cache_hit
           FROM ai_cost_ledger WHERE run_id = $1`,
        [runId],
      );
      return rows.rows;
    };
    try {
      expect(await booked(hit)).toEqual([
        { cost_micros: '0', prompt_tokens: 3, completion_tokens: 2, cache_hit: true },
      ]);
      expect(await booked(miss)).toEqual([
        { cost_micros: '10', prompt_tokens: 3, completion_tokens: 2, cache_hit: false },
      ]);
    } finally {
      await db.pool.query('DELETE FROM ai_budget_holds');
    }
  });

  it('REQ-416: a run that already pinned a version keeps sending it, whatever the gateway answers', async () => {
    await storeRunKey(1);
    const runId = await trigger(routed());
    await db.pool.query(`UPDATE runs SET route_pins = '{"smart": 2}' WHERE id = $1`, [runId]);
    const gateway = new Gateway('5');
    await service(gateway).runHandler(await claim(runId), ctx());
    expect(gateway.requests.map((r) => r.route?.version)).toEqual([2, 2]);
    expect(await runOf(runId)).toMatchObject({ status: 'succeeded', route_pins: { smart: 2 } });
  });

  it('REQ-416: with no run key the step fails ai_run_key_missing, permanently, and nothing is called', async () => {
    const gateway = new Gateway('1');
    const runId = await trigger(routed());
    await service(gateway).runHandler(await claim(runId), ctx());
    expect(gateway.requests).toEqual([]);
    expect(await runOf(runId)).toMatchObject({
      status: 'failed',
      error: { code: 'ai_run_key_missing' },
      route_pins: {},
    });
  });

  it('REQ-416: a sealed key copied in from another generation does not open: ai_run_key_missing', async () => {
    await storeRunKey(2, 1);
    const gateway = new Gateway('1');
    const runId = await trigger(routed());
    await service(gateway).runHandler(await claim(runId), ctx());
    expect(gateway.requests).toEqual([]);
    expect(await runOf(runId)).toMatchObject({
      status: 'failed',
      error: { code: 'ai_run_key_missing' },
    });
  });

  it('REQ-416: a key service outage fails the attempt as secret_unavailable, transient, and nothing is called', async () => {
    await storeRunKey(1);
    const real = createLocalSecretCipher(KEK);
    const down: SecretCipher = {
      ...real,
      currentKekId: real.currentKekId,
      unwrap: () => Promise.reject(new SecretsUnavailableError('key service unreachable')),
    };
    const gateway = new Gateway('1');
    const runId = await trigger(routed());
    await service(gateway, down).runHandler(await claim(runId), ctx());
    expect(gateway.requests).toEqual([]);
    const step = await db.pool.query<{ status: string; error: { code: string } | null }>(
      'SELECT status, error FROM steps WHERE run_id = $1',
      [runId],
    );
    // Retried later, not failed: the key is fine, the service that opens it is not.
    expect(step.rows[0]).toMatchObject({ error: { code: 'secret_unavailable' } });
    expect((await runOf(runId))?.status).not.toBe('failed');
  });

  it('REQ-416: a worker without the run key resolver fails a routed attempt as transient secret_unavailable', async () => {
    await storeRunKey(1);
    const gateway = new Gateway('1');
    const runId = await trigger(routed());
    await service(gateway, createLocalSecretCipher(KEK), false).runHandler(
      await claim(runId),
      ctx(),
    );
    expect(gateway.requests).toEqual([]);
    const step = await db.pool.query<{ error: { code: string } | null }>(
      'SELECT error FROM steps WHERE run_id = $1',
      [runId],
    );
    expect(step.rows[0]).toMatchObject({ error: { code: 'secret_unavailable' } });
    expect((await runOf(runId))?.status).not.toBe('failed');
  });

  it('REQ-416: a step that fails after the gateway answered still pins the version for the run', async () => {
    await storeRunKey(1);
    const gateway = new Gateway('4', '{"category":"neither"}');
    const runId = await trigger(routed());
    await service(gateway).runHandler(await claim(runId), ctx());
    // The repair call already sends the version the first call got.
    expect(gateway.requests.map((r) => r.route?.version)).toEqual([undefined, 4]);
    expect(await runOf(runId)).toMatchObject({ status: 'failed', route_pins: { smart: 4 } });
  });

  it('REQ-416: node ids and route names like constructor are read as own entries only', async () => {
    await storeRunKey(1);
    seq += 1;
    const def: WorkflowDefinition = {
      id: `wf_routed_${String(seq)}`,
      name: 'Routed',
      trigger: { type: 'manual' },
      entry: 'first',
      limits: { max_steps: 5 },
      ai_routes: { first: 'constructor' },
      nodes: [
        {
          id: 'first',
          type: 'ai',
          params: { prompt: 'Sort it', output_schema: schema },
          next: 'toString',
        },
        {
          id: 'toString',
          type: 'ai',
          params: { prompt: 'Again', output_schema: schema },
          next: null,
        },
      ],
    };
    const checked = validateDefinition(def, catalog, { aiRoutes: true });
    if (!checked.ok) throw new Error(JSON.stringify(checked.errors));
    const gateway = new Gateway('2');
    const runId = await trigger(def);
    await service(gateway).runHandler(await claim(runId), ctx());
    // The routed node goes to its route; the unrouted `toString` node calls the worker's model.
    expect(
      gateway.requests.map((r) => ({ model: r.model, routed: r.route !== undefined })),
    ).toEqual([
      { model: 'constructor', routed: true },
      { model: 'alpha-small', routed: false },
    ]);
    expect(await runOf(runId)).toMatchObject({
      status: 'succeeded',
      route_pins: { constructor: 2 },
    });
  });

  it('REQ-416: with per-node models on, a routed node calls its route and an unrouted node its pinned model, each held within budget', async () => {
    await storeRunKey(1);
    await db.pool.query(
      `INSERT INTO ai_prices (model, effective_from, input_per_million_micros, output_per_million_micros, source)
       VALUES ('alpha-small', now() - interval '1 day', 1000000, 1000000, 'test'),
              ('node-model-b', now() - interval '1 day', 1000000, 1000000, 'test')
       ON CONFLICT DO NOTHING`,
    );
    await db.pool.query(
      `INSERT INTO ai_budgets (workspace_id, scope, workflow_id, limit_micros)
       VALUES ('ws_default', 'workspace', '', 100000)`,
    );
    try {
      seq += 1;
      const def: WorkflowDefinition = { ...routed(), id: `wf_routed_models_${String(seq)}` };
      const both: WorkflowDefinition = { ...def, ai_routes: { first: 'smart' } };
      const nodeModels: NodeModels = {
        // The routed node's own model is pinned but never called (D-1643). It has no price row:
        // a routed hold is priced at the dearest priced model (D-2673), tested on its own below.
        byNode: new Map([
          [nodeModelKey(both.id, 'first'), 'route-pricey'],
          [nodeModelKey(both.id, 'second'), 'node-model-b'],
        ]),
        allowed: new Set(['alpha-small', 'node-model-b', 'route-pricey']),
      };
      const gateway = new Gateway('2');
      const runId = await trigger(both);
      await service(gateway, createLocalSecretCipher(KEK), true, {
        nodeModels,
        aiBudgets: { model: 'alpha-small', maxTokens: 256, timeoutMs: 15_000 },
      }).runHandler(await claim(runId), ctx());
      expect(
        gateway.requests.map((r) => ({ model: r.model, routed: r.route !== undefined })),
      ).toEqual([
        { model: 'smart', routed: true },
        { model: 'node-model-b', routed: false },
      ]);
      const run = await db.pool.query<{
        status: string;
        route_pins: unknown;
        ai_node_models: unknown;
      }>('SELECT status, route_pins, ai_node_models FROM runs WHERE id = $1', [runId]);
      expect(run.rows[0]).toEqual({
        status: 'succeeded',
        route_pins: { smart: 2 },
        ai_node_models: { first: 'route-pricey', second: 'node-model-b' },
      });
      const booked = await db.pool.query<{ model_requested: string }>(
        'SELECT model_requested FROM ai_cost_ledger WHERE run_id = $1 ORDER BY step_seq',
        [runId],
      );
      expect(booked.rows.map((r) => r.model_requested)).toEqual(['smart', 'node-model-b']);
    } finally {
      await db.pool.query('DELETE FROM ai_budgets');
      await db.pool.query('DELETE FROM ai_budget_holds');
    }
  });

  it('REQ-416, REQ-417: a routed node is held at least at AI_MODEL, so a budget below that hold stops it before any call', async () => {
    await storeRunKey(1);
    await db.pool.query(
      `INSERT INTO ai_prices (model, effective_from, input_per_million_micros, output_per_million_micros, source)
       VALUES ('alpha-small', now() - interval '1 day', 1000000, 1000000, 'test')
       ON CONFLICT DO NOTHING`,
    );
    seq += 1;
    const def: WorkflowDefinition = { ...routed(), id: `wf_routed_hold_${String(seq)}` };
    const both: WorkflowDefinition = { ...def, ai_routes: { first: 'smart' } };
    // Scoped to this fresh workflow so earlier tests' spend doesn't count. An alpha-small attempt
    // holds a few hundred micros; the route name has no price row and holds the 1-micro minimum,
    // so a hold priced at the route (or no hold at all) would let this run through.
    await db.pool.query(
      `INSERT INTO ai_budgets (workspace_id, scope, workflow_id, limit_micros)
       VALUES ('ws_default', 'workflow', $1, 1)`,
      [both.id],
    );
    try {
      const gateway = new Gateway('2');
      const runId = await trigger(both);
      await service(gateway, createLocalSecretCipher(KEK), true, {
        nodeModels: { byNode: new Map(), allowed: new Set(['alpha-small']) },
        aiBudgets: { model: 'alpha-small', maxTokens: 256, timeoutMs: 15_000 },
      }).runHandler(await claim(runId), ctx());
      expect(gateway.requests).toEqual([]);
      const run = await db.pool.query<{ status: string; error: unknown }>(
        'SELECT status, error FROM runs WHERE id = $1',
        [runId],
      );
      expect(run.rows[0]).toMatchObject({
        status: 'failed',
        error: { code: 'ai_budget_exceeded', node_id: 'first' },
      });
    } finally {
      await db.pool.query('DELETE FROM ai_budgets');
      await db.pool.query('DELETE FROM ai_budget_holds');
    }
  });

  it('REQ-416, REQ-417: a routed node is held at the dearest priced model, so a budget that fits AI_MODEL but not that stops it', async () => {
    await storeRunKey(1);
    await db.pool.query(
      `INSERT INTO ai_prices (model, effective_from, input_per_million_micros, output_per_million_micros, source)
       VALUES ('alpha-small', now() - interval '1 day', 1000000, 1000000, 'test')
       ON CONFLICT DO NOTHING`,
    );
    seq += 1;
    const both: WorkflowDefinition = {
      ...routed(),
      id: `wf_routed_dearest_${String(seq)}`,
      ai_routes: { first: 'smart' },
    };
    // An alpha-small attempt holds a few thousand micros at most; at route-dearest's price it is
    // a thousand times that, so only a hold priced at the dearest model is refused.
    await db.pool.query(
      `INSERT INTO ai_budgets (workspace_id, scope, workflow_id, limit_micros)
       VALUES ('ws_default', 'workflow', $1, 100000)`,
      [both.id],
    );
    const budgets = { aiBudgets: { model: 'alpha-small', maxTokens: 256, timeoutMs: 15_000 } };
    try {
      // With nothing priced above AI_MODEL, the routed node's hold fits as it did before.
      const before = new Gateway('2');
      const fits = await trigger(both);
      await service(before, undefined, true, budgets).runHandler(await claim(fits), ctx());
      expect((await runOf(fits))?.status).toBe('succeeded');

      await db.pool.query(
        `INSERT INTO ai_prices (model, effective_from, input_per_million_micros, output_per_million_micros, source)
         VALUES ('route-dearest', now() - interval '1 day', 1000000000, 1000000000, 'test')`,
      );
      const gateway = new Gateway('2');
      const runId = await trigger(both);
      await service(gateway, undefined, true, budgets).runHandler(await claim(runId), ctx());
      expect(gateway.requests).toEqual([]);
      const run = await db.pool.query<{ status: string; error: unknown }>(
        'SELECT status, error FROM runs WHERE id = $1',
        [runId],
      );
      expect(run.rows[0]).toMatchObject({
        status: 'failed',
        error: { code: 'ai_budget_exceeded', node_id: 'first' },
      });
    } finally {
      await db.pool.query('DELETE FROM ai_budgets');
      await db.pool.query('DELETE FROM ai_budget_holds');
      await db.pool.query(`DELETE FROM ai_prices WHERE model = 'route-dearest'`);
    }
  });

  it('REQ-416, REQ-417: an unrouted pinned node runs before a routed node fails the dearest hold', async () => {
    await storeRunKey(1);
    await db.pool.query(
      `INSERT INTO ai_prices (model, effective_from, input_per_million_micros, output_per_million_micros, source)
       VALUES ('node-model-a', now() - interval '1 day', 1000000, 1000000, 'test'),
              ('route-dearest-second', now() - interval '1 day', 1000000000, 1000000000, 'test')`,
    );
    seq += 1;
    const def: WorkflowDefinition = {
      ...routed(),
      id: `wf_unrouted_then_routed_dearest_${String(seq)}`,
      ai_routes: { second: 'smart' },
    };
    await db.pool.query(
      `INSERT INTO ai_budgets (workspace_id, scope, workflow_id, limit_micros)
       VALUES ('ws_default', 'workflow', $1, 100000)`,
      [def.id],
    );
    try {
      const nodeModels: NodeModels = {
        byNode: new Map([[nodeModelKey(def.id, 'first'), 'node-model-a']]),
        allowed: new Set(['alpha-small', 'node-model-a']),
      };
      const gateway = new Gateway('2');
      const runId = await trigger(def);
      await service(gateway, createLocalSecretCipher(KEK), true, {
        nodeModels,
        aiBudgets: { model: 'alpha-small', maxTokens: 256, timeoutMs: 15_000 },
      }).runHandler(await claim(runId), ctx());
      expect(
        gateway.requests.map((r) => ({ model: r.model, routed: r.route !== undefined })),
      ).toEqual([{ model: 'node-model-a', routed: false }]);
      const run = await db.pool.query<{ status: string; error: unknown }>(
        'SELECT status, error FROM runs WHERE id = $1',
        [runId],
      );
      expect(run.rows[0]).toMatchObject({
        status: 'failed',
        error: { code: 'ai_budget_exceeded', node_id: 'second' },
      });
    } finally {
      await db.pool.query('DELETE FROM ai_budgets');
      await db.pool.query('DELETE FROM ai_budget_holds');
      await db.pool.query('DELETE FROM ai_cost_ledger WHERE workflow_id = $1', [def.id]);
      await db.pool.query(
        `DELETE FROM ai_prices WHERE model IN ('node-model-a', 'route-dearest-second')`,
      );
    }
  });
});
