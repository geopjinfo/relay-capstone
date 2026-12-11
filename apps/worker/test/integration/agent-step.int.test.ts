import { readFileSync } from 'node:fs';
import { pino } from 'pino';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  createDb,
  createPool,
  createRepositories,
  createUnitOfWork,
  type Repositories,
  type UnitOfWork,
} from '@relay/db';
import {
  agentExecutor,
  agentToolExecutor,
  conditionExecutor,
  extensionStepFeatures,
  httpRequestExecutor,
  loadCatalogs,
  nodeModelKey,
  orderActionExecutor,
  retryPolicy,
  validateDefinition,
  type AiProvider,
  type AiRequest,
  type AiResponse,
  type NodeExecutor,
  type NodeModels,
  type OutboundRequest,
  type OutboundResponse,
  type SideEffectClient,
  type WorkflowDefinition,
} from '@relay/engine';
import { newRunId } from '../../../../test/harness/builders.js';
import { createTestDatabase, type TestDatabase } from '../../../../test/harness/test-db.js';
import type { RunHandlerContext } from '../../src/services/run-handler.js';
import { createLeaseService, type LeaseService } from '../../src/services/lease-service.js';
import type { AiBudgetHolds } from '../../src/services/budget-hold.js';
import { withOrgRoutes, type AiKeyPolicy } from '../../src/services/ai-key-policy.js';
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

const ctx = (signal = new AbortController().signal): RunHandlerContext => ({
  signal,
  log,
  exclusive: (fn) => fn(),
});

/** A receiver that keeps one effect per idempotency key, like the mock world (REQ-009). */
class Receiver implements SideEffectClient {
  readonly sends: OutboundRequest[] = [];
  readonly effects = new Map<string, unknown>();
  /** Aborts the caller's lease after this many sends land, as a kill after the send would. */
  dieAfterSend: AbortController | null = null;
  send(request: OutboundRequest): Promise<OutboundResponse> {
    this.sends.push(request);
    const key = request.idempotencyKey;
    const replayed = key !== undefined && this.effects.has(key);
    if (key !== undefined && !replayed) this.effects.set(key, request.body);
    this.dieAfterSend?.abort();
    this.dieAfterSend = null;
    return Promise.resolve({
      status: 200,
      body: { ok: true, order_id: 'ord_1', total: 40 },
      replayed,
    });
  }
}

class ScriptedProvider implements AiProvider {
  readonly requests: AiRequest[] = [];
  constructor(private readonly replies: string[]) {}
  complete(request: AiRequest): Promise<AiResponse> {
    this.requests.push(request);
    const text = this.replies.shift();
    if (text === undefined) return Promise.reject(new Error('no scripted reply left'));
    return Promise.resolve({
      text,
      usage: { prompt: 10, completion: 5 },
      model: 'alpha-small',
      finishReason: 'stop',
    });
  }
}

const call = (tool: string) =>
  JSON.stringify({ action: 'call_tool', tool, arguments: { order_id: 'ord_1' } });
const finish = JSON.stringify({ action: 'finish', result: { decision: 'refund' } });

/** Per-node models with the ledger and budget holds on, as a production worker runs them. */
interface ModelOptions {
  readonly nodeModels: NodeModels;
  readonly aiBudgets?: AiBudgetHolds;
}

function service(
  provider: AiProvider,
  client: SideEffectClient,
  models?: ModelOptions,
  aiKeys?: AiKeyPolicy,
) {
  const http = httpRequestExecutor({ client });
  const allowed = models === undefined ? {} : { allowedModels: models.nodeModels.allowed };
  const executors: Record<string, NodeExecutor> = {
    agent: agentExecutor({
      provider,
      model: 'alpha-small',
      maxTokens: 512,
      timeoutMs: 5_000,
      ...allowed,
    }),
    agent_tool: agentToolExecutor(http),
    condition: conditionExecutor,
    order_action: orderActionExecutor({ client, mockWorldUrl: 'http://localhost:9210' }),
  };
  return createStepService({
    enforceLimits: false,
    ...(aiKeys === undefined ? {} : { aiKeys }),
    ...(models === undefined
      ? {}
      : {
          costLedger: true,
          nodeModels: models.nodeModels,
          ...(models.aiBudgets === undefined ? {} : { aiBudgets: models.aiBudgets }),
        }),
    uow,
    catalog: catalogs.pack,
    extension: catalogs.extension,
    stepCeiling: 1_000,
    retry: retryPolicy({ httpMaxRetries: 3, retryBaseMs: 2_000, retryCapMs: 30_000 }),
    random: () => 0.5,
    executors,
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

const toolSchema = {
  type: 'object',
  properties: { order_id: { type: 'string' } },
  required: ['order_id'],
  additionalProperties: false,
};

function definition(after: WorkflowDefinition['nodes'] = []): WorkflowDefinition {
  seq += 1;
  return {
    id: `wf_agent_${String(seq)}`,
    name: 'Agent test',
    trigger: { type: 'manual' },
    entry: 'agent',
    limits: { max_steps: 20 },
    nodes: [
      {
        id: 'agent',
        type: 'agent',
        params: {
          prompt: 'Decide on order {{trigger.body.order_id}}',
          output_schema: {
            type: 'object',
            properties: { decision: { type: 'string', enum: ['refund', 'deny'] } },
            required: ['decision'],
            additionalProperties: false,
          },
          tools: {
            lookup_order: {
              description: 'Reads an order.',
              input_schema: toolSchema,
              request: { method: 'GET', url: 'http://localhost:9210/orders' },
            },
            refund: {
              description: 'Refunds an order.',
              input_schema: toolSchema,
              request: { method: 'POST', url: 'http://localhost:9210/refunds' },
            },
          },
        },
        next: after[0]?.id ?? null,
      },
      ...after,
    ],
  };
}

async function start(def: WorkflowDefinition): Promise<string> {
  const checked = validateDefinition(def, catalogs.pack, {
    extension: catalogs.extension,
    agentNode: true,
  });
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
      input: { order_id: 'ord_1' },
      traceId: 'a'.repeat(32),
      traceParent: null,
    });
    if (created.kind !== 'created') throw new Error(`trigger refused: ${created.kind}`);
    await r.jobs.enqueue(runId);
    return { ok: true };
  });
  return runId;
}

async function drive(
  runId: string,
  provider: AiProvider,
  client: SideEffectClient,
  signal?: AbortSignal,
  models?: ModelOptions,
  aiKeys?: AiKeyPolicy,
): Promise<void> {
  const lease = await leases.claim();
  if (lease?.runId !== runId) throw new Error(`claimed ${String(lease?.runId)}, wanted ${runId}`);
  await service(provider, client, models, aiKeys).runHandler(lease, ctx(signal));
}

// Decided through the repositories as the decision api does; the api's own route has its tests.
async function approve(runId: string): Promise<number> {
  const pending = await db.pool.query<{ id: string; step_seq: number }>(
    `SELECT id, step_seq FROM approvals WHERE run_id = $1 AND status = 'pending'`,
    [runId],
  );
  const row = pending.rows[0];
  if (row === undefined) throw new Error('no pending approval');
  await uow.transaction(async (r) => {
    await r.jobs.lockForUpdate(runId);
    await r.approvals.decidePending(row.id, 'approved', 'demo-approver');
    await r.jobs.markReady(runId);
    return { ok: true };
  });
  return row.step_seq;
}

async function rows(runId: string) {
  const res = await db.pool.query<{
    step_seq: number;
    node_id: string;
    node_type: string;
    status: string;
    idempotency_key: string | null;
    output: Record<string, unknown> | null;
  }>(
    'SELECT step_seq, node_id, node_type, status, idempotency_key, output FROM steps WHERE run_id = $1 ORDER BY step_seq',
    [runId],
  );
  return res.rows;
}

async function run(runId: string) {
  const res = await db.pool.query<{
    status: string;
    steps_executed: number;
    error: { code: string } | null;
  }>('SELECT status, steps_executed, error FROM runs WHERE id = $1', [runId]);
  return res.rows[0];
}

describe('agent step in the worker', () => {
  it('REQ-286: only a worker declaring agent_step claims a run that holds an agent node', async () => {
    const runId = await start(definition());
    const required = await db.pool.query<{ required_features: string[] }>(
      'SELECT required_features FROM runs WHERE id = $1',
      [runId],
    );
    expect(required.rows[0]?.required_features).toEqual(['agent_step']);
    expect(await plain.claim()).toBeNull();
    expect((await leases.claim())?.runId).toBe(runId);
  });

  it('REQ-286: every model turn and tool call is its own row and step_seq, under the agent node', async () => {
    const runId = await start(
      definition([
        {
          id: 'check',
          type: 'condition',
          params: { left: '{{nodes.agent.output.result.decision}}', op: 'equals', right: 'refund' },
          on_true: null,
          on_false: null,
        },
      ]),
    );
    const receiver = new Receiver();
    const provider = new ScriptedProvider([call('lookup_order'), finish]);
    await drive(runId, provider, receiver);
    expect(
      (await rows(runId)).map((r) => [
        r.step_seq,
        r.node_id,
        r.node_type,
        r.status,
        r.idempotency_key,
      ]),
    ).toEqual([
      [1, 'agent', 'agent', 'succeeded', null],
      [2, 'agent', 'agent_tool', 'succeeded', null],
      [3, 'agent', 'agent', 'succeeded', null],
      [4, 'check', 'condition', 'succeeded', null],
    ]);
    expect(await run(runId)).toMatchObject({ status: 'succeeded', steps_executed: 4 });
    // A later step reads the finished result.
    expect((await rows(runId))[3]).toMatchObject({ node_id: 'check', output: { result: true } });
    expect((await rows(runId))[2]?.output).toEqual({
      status: 'final',
      turn: 2,
      result: { decision: 'refund' },
    });
    expect(receiver.sends.map((s) => [s.method, s.url])).toEqual([
      ['GET', 'http://localhost:9210/orders?order_id=ord_1'],
    ]);
  });

  it("REQ-765: an org plan's agent_turns of 2 makes the second turn the last, so a tool call there fails", async () => {
    await db.pool.query(
      `UPDATE org_plans SET limits = '{"agent_turns": 2}' WHERE org_id = 'org_default'`,
    );
    let runId: string;
    try {
      runId = await start(definition());
    } finally {
      await db.pool.query(`UPDATE org_plans SET limits = '{}' WHERE org_id = 'org_default'`);
    }
    const provider = new ScriptedProvider([
      call('lookup_order'),
      call('lookup_order'),
      call('lookup_order'),
    ]);
    await drive(runId, provider, new Receiver());
    expect((await rows(runId)).map((r) => r.node_type)).toEqual(['agent', 'agent_tool', 'agent']);
    expect(await run(runId)).toMatchObject({ status: 'failed' });
    // Its last turn was told so, though the node itself allows the default of more.
    expect(provider.requests[1]?.messages[0]?.content).toContain('This is your last turn');
  });

  it('REQ-286: a tool that writes parks on its own approval with nothing sent, then sends once under its key', async () => {
    const runId = await start(definition());
    const receiver = new Receiver();
    const provider = new ScriptedProvider([call('refund'), finish]);
    await drive(runId, provider, receiver);
    expect(await run(runId)).toMatchObject({ status: 'waiting_approval', steps_executed: 2 });
    const parked = (await rows(runId))[1];
    expect(parked).toMatchObject({
      node_type: 'agent_tool',
      status: 'waiting',
      idempotency_key: null,
    });
    expect(receiver.sends).toEqual([]);

    expect(await approve(runId)).toBe(2);
    await drive(runId, provider, receiver);
    expect(await run(runId)).toMatchObject({ status: 'succeeded', steps_executed: 3 });
    expect(receiver.sends.map((s) => [s.method, s.idempotencyKey, s.body])).toEqual([
      ['POST', `${runId}:2`, { order_id: 'ord_1' }],
    ]);
    expect((await rows(runId))[1]).toMatchObject({
      status: 'succeeded',
      idempotency_key: `${runId}:2`,
    });
  });

  it('REQ-286: an approved tool call is not a gate, so a sensitive node after the agent still needs one (D-021)', async () => {
    const runId = await start(
      definition([
        {
          id: 'refund_order',
          type: 'order_action',
          params: { action: 'refund', order_id: 'ord_1', amount_usd: 5 },
          next: null,
        },
      ]),
    );
    const receiver = new Receiver();
    const provider = new ScriptedProvider([call('refund'), finish]);
    await drive(runId, provider, receiver);
    await approve(runId);
    await drive(runId, provider, receiver);
    expect(await run(runId)).toMatchObject({
      status: 'failed',
      error: { code: 'approval_required' },
    });
    expect(receiver.sends).toHaveLength(1);
  });

  it('REQ-286: a worker lost after sending an approved tool call is replaced by one that re-sends under the same key, one effect', async () => {
    const runId = await start(definition());
    const receiver = new Receiver();
    const provider = new ScriptedProvider([call('refund'), finish]);
    await drive(runId, provider, receiver);
    await approve(runId);
    // The send lands, then the lease is lost before the result checkpoint commits.
    const dying = new AbortController();
    receiver.dieAfterSend = dying;
    await drive(runId, provider, receiver, dying.signal);
    expect((await rows(runId))[1]).toMatchObject({
      status: 'dispatching',
      idempotency_key: `${runId}:2`,
    });
    await db.pool.query(
      `UPDATE jobs SET lease_expires_at = now() - interval '1 second' WHERE run_id = $1`,
      [runId],
    );
    await drive(runId, provider, receiver);
    expect(await run(runId)).toMatchObject({ status: 'succeeded', steps_executed: 3 });
    expect(receiver.sends.map((s) => s.idempotencyKey)).toEqual([`${runId}:2`, `${runId}:2`]);
    expect(receiver.effects.size).toBe(1);
    // The model was asked for one turn before the call and one after: the reclaim replanned, it didn't re-ask.
    expect(provider.requests).toHaveLength(2);
  });
});

describe('agent step of a routed org (REQ-719 part three)', () => {
  it("REQ-719: every turn of a routed org's agent step runs on the org's model, none on the worker's", async () => {
    const runId = await start(definition());
    const worker = new ScriptedProvider([]);
    const org = new ScriptedProvider([call('lookup_order'), finish]);
    const keys = withOrgRoutes({
      routes: new Map([['org_default', org]]),
      orgOf: () => 'org_default',
      next: null,
    });
    await drive(runId, worker, new Receiver(), undefined, undefined, keys);
    expect(org.requests).toHaveLength(2);
    expect(worker.requests).toEqual([]);
    expect((await run(runId))?.status).toBe('succeeded');
  });
});

describe('agent node per-node model (REQ-289)', () => {
  /** Answers as the model asked for, as a real provider does; the ledger prices that answer. */
  class EchoProvider extends ScriptedProvider {
    override async complete(request: AiRequest): Promise<AiResponse> {
      return { ...(await super.complete(request)), model: request.model };
    }
  }
  const choices = (workflowId: string, model: string): NodeModels => ({
    byNode: new Map([[nodeModelKey(workflowId, 'agent'), model]]),
    allowed: new Set(['alpha-small', 'agent-pricey-model']),
  });
  // $1,000 per million tokens either way: a worst-case hold for 512 tokens is far over $0.10.
  const HOLDS: AiBudgetHolds = { model: 'alpha-small', maxTokens: 512, timeoutMs: 5_000 };
  beforeAll(async () => {
    await db.pool.query(
      `INSERT INTO ai_prices (model, effective_from, input_per_million_micros, output_per_million_micros, source)
       VALUES ('alpha-small', now() - interval '1 day', 1000000, 1000000, 'test'),
              ('agent-pricey-model', now() - interval '1 day', 1000000000, 1000000000, 'test')`,
    );
  });
  afterEach(async () => {
    await db.pool.query('DELETE FROM ai_budgets');
    await db.pool.query('DELETE FROM ai_budget_holds');
  });
  const booked = async (runId: string) =>
    (
      await db.pool.query<{ model_requested: string; cost_micros: string | null }>(
        `SELECT model_requested, cost_micros FROM ai_cost_ledger
         WHERE run_id = $1 ORDER BY step_seq, attempt, call_no`,
        [runId],
      )
    ).rows;

  it('REQ-289: every agent turn asks for the model its run pinned, and the ledger books it', async () => {
    const def = definition();
    const runId = await start(def);
    const provider = new EchoProvider([call('lookup_order'), finish]);
    await drive(runId, provider, new Receiver(), undefined, {
      nodeModels: choices(def.id, 'agent-pricey-model'),
    });
    expect(provider.requests.map((r) => r.model)).toEqual([
      'agent-pricey-model',
      'agent-pricey-model',
    ]);
    const run = await db.pool.query<{ status: string; ai_node_models: unknown }>(
      'SELECT status, ai_node_models FROM runs WHERE id = $1',
      [runId],
    );
    expect(run.rows[0]).toEqual({
      status: 'succeeded',
      ai_node_models: { agent: 'agent-pricey-model' },
    });
    const rows = await booked(runId);
    expect(rows.map((r) => r.model_requested)).toEqual([
      'agent-pricey-model',
      'agent-pricey-model',
    ]);
    // 15 tokens a turn at $1,000 per million tokens.
    expect(rows.map((r) => Number(r.cost_micros))).toEqual([15_000, 15_000]);
  });

  it("REQ-289: an agent turn's budget hold is priced at its pinned model", async () => {
    await db.pool.query(
      `INSERT INTO ai_budgets (workspace_id, scope, workflow_id, limit_micros)
       VALUES ('ws_default', 'workspace', '', 100000)`,
    );
    // The default model's worst case fits $0.10; the pinned model's does not.
    const fits = definition();
    const fitsRun = await start(fits);
    const cheap = new EchoProvider([finish]);
    await drive(fitsRun, cheap, new Receiver(), undefined, {
      nodeModels: choices('wf_some_other', 'agent-pricey-model'),
      aiBudgets: HOLDS,
    });
    expect(cheap.requests.map((r) => r.model)).toEqual(['alpha-small']);

    const def = definition();
    const runId = await start(def);
    const provider = new EchoProvider([finish]);
    await drive(runId, provider, new Receiver(), undefined, {
      nodeModels: choices(def.id, 'agent-pricey-model'),
      aiBudgets: HOLDS,
    });
    expect(provider.requests).toHaveLength(0);
    const run = await db.pool.query<{ status: string; error: unknown }>(
      'SELECT status, error FROM runs WHERE id = $1',
      [runId],
    );
    expect(run.rows[0]).toMatchObject({
      status: 'failed',
      error: { code: 'ai_budget_exceeded', node_id: 'agent' },
    });
  });

  it('REQ-289: an agent turn whose pinned model left the allowlist fails before any hold or call', async () => {
    const def = definition();
    const runId = await start(def);
    await db.pool.query(`UPDATE runs SET ai_node_models = '{"agent":"huge"}' WHERE id = $1`, [
      runId,
    ]);
    const provider = new EchoProvider([finish]);
    await drive(runId, provider, new Receiver(), undefined, {
      nodeModels: choices(def.id, 'agent-pricey-model'),
      aiBudgets: HOLDS,
    });
    expect(provider.requests).toHaveLength(0);
    const holds = await db.pool.query('SELECT 1 FROM ai_budget_holds WHERE run_id = $1', [runId]);
    expect(holds.rowCount).toBe(0);
    const run = await db.pool.query<{ error: unknown }>('SELECT error FROM runs WHERE id = $1', [
      runId,
    ]);
    expect(run.rows[0]?.error).toMatchObject({ code: 'ai_model_not_allowed', node_id: 'agent' });
  });
});
