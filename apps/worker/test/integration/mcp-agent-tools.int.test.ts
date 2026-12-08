import { readFileSync } from 'node:fs';
import { pino } from 'pino';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createLocalSecretCipher } from '@relay/clients';
import {
  createConnectionReader,
  createConnectionRepository,
  createDb,
  createPool,
  createRepositories,
  createSecretReader,
  createSecretRepository,
  createUnitOfWork,
  type ConnectionType,
  type Repositories,
  type UnitOfWork,
} from '@relay/db';
import {
  agentExecutor,
  agentToolExecutor,
  connectionSecretRef,
  httpRequestExecutor,
  loadCatalogs,
  retryPolicy,
  validateDefinition,
  type AiProvider,
  type AiRequest,
  type AiResponse,
  type McpCallRequest,
  type McpCaller,
  type WorkflowDefinition,
} from '@relay/engine';
import { newRunId } from '../../../../test/harness/builders.js';
import { createTestDatabase, type TestDatabase } from '../../../../test/harness/test-db.js';
import { declaredFeatures } from '../../src/compose.js';
import type { RunHandlerContext } from '../../src/services/run-handler.js';
import { createConnectionResolver } from '../../src/services/connection-resolver.js';
import { createLeaseService, type LeaseService } from '../../src/services/lease-service.js';
import { createStepService } from '../../src/services/step-service.js';

const catalogs = loadCatalogs(
  JSON.parse(
    readFileSync(new URL('../../../../pack/data/node_catalog.json', import.meta.url), 'utf8'),
  ),
  { extension: true },
);
const log = pino({ level: 'silent' });
const KEK = Buffer.alloc(32, 7);
const WS = 'ws_default';
const SERVER = 'https://mcp.vendor.test/mcp';
const ORIGIN = 'https://mcp.vendor.test:443';
const TOKEN = 'Bearer mcp-secret-9f3e';

let db: TestDatabase;
let pool: { end(): Promise<void> };
let uow: UnitOfWork<Repositories>;
let kysely: ReturnType<typeof createDb>;
let leases: LeaseService;
let older: LeaseService;
let seq = 0;

const calls: McpCallRequest[] = [];
const caller: McpCaller = (req) => {
  calls.push(req);
  return Promise.resolve({
    isError: false,
    content: [{ type: 'text', text: `${req.tool} ok` }],
    structuredContent: { found: 1 },
  });
};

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

const callTool = (tool: string) =>
  JSON.stringify({ action: 'call_tool', tool, arguments: { query: 'crash on save' } });
const finish = JSON.stringify({ action: 'finish', result: { done: true } });

function service(provider: AiProvider) {
  return createStepService({
    enforceLimits: false,
    uow,
    catalog: catalogs.pack,
    extension: catalogs.extension,
    stepCeiling: 1_000,
    retry: retryPolicy({ httpMaxRetries: 2, retryBaseMs: 2_000, retryCapMs: 30_000 }),
    random: () => 0.5,
    executors: {
      agent: agentExecutor({ provider, model: 'alpha-small', maxTokens: 512, timeoutMs: 5_000 }),
      agent_tool: agentToolExecutor(
        httpRequestExecutor({
          client: { send: () => Promise.reject(new Error('no http tool in these tests')) },
        }),
        caller,
      ),
    },
    connections: createConnectionResolver({
      uow: createUnitOfWork(kysely, (ex) => ({
        secretReads: createSecretReader(ex),
        connectionReads: createConnectionReader(ex),
      })),
      cipher: createLocalSecretCipher(KEK),
    }),
  });
}

const ctx = (): RunHandlerContext => ({
  signal: new AbortController().signal,
  log,
  exclusive: (fn) => fn(),
});

interface Put {
  readonly type?: ConnectionType;
  readonly config?: Record<string, string>;
  readonly secrets?: Record<string, string>;
  readonly origins?: readonly string[];
}

/** Adds the next version of `name`, sealed as the api's put does (D-1270). */
async function put(name: string, p: Put = {}): Promise<number> {
  const cipher = createLocalSecretCipher(KEK);
  const work = createUnitOfWork(kysely, (ex) => ({
    secrets: createSecretRepository(ex, { workspaceId: WS }),
    connections: createConnectionRepository(ex, { workspaceId: WS }),
  }));
  const res = await work.transaction(async ({ secrets, connections }) => {
    const stored = await secrets.lockKey();
    let dataKey: Buffer;
    if (stored === null) {
      const made = await cipher.newKey(WS);
      await secrets.createKey(made.wrapped);
      dataKey = made.dataKey;
    } else {
      dataKey = await cipher.unwrap(WS, stored);
    }
    const current = await connections.lock(name);
    const version = (current?.currentVersion ?? 0) + 1;
    const added = await connections.addVersion({
      name,
      version,
      type: p.type ?? 'mcp',
      config: p.config ?? {
        url: SERVER,
        tools: 'search_issues,create_issue',
        read_only_tools: 'search_issues',
      },
      allowedOrigins: p.origins ?? [ORIGIN],
      secrets: {
        kind: 'own',
        ciphertext: cipher.seal(
          dataKey,
          connectionSecretRef(WS, name, version),
          JSON.stringify(p.secrets ?? { token: TOKEN }),
        ),
      },
    });
    return { ok: true, version: added.version };
  });
  return res.version;
}

async function disable(name: string): Promise<void> {
  await createUnitOfWork(kysely, (ex) => ({
    connections: createConnectionRepository(ex, { workspaceId: WS }),
  })).transaction(async ({ connections }) => {
    await connections.setStatus(name, 'disabled');
    return { ok: true };
  });
}

function definition(connection: string): WorkflowDefinition {
  seq += 1;
  const schema = {
    type: 'object',
    properties: { query: { type: 'string' } },
    required: ['query'],
    additionalProperties: false,
  };
  const def: WorkflowDefinition = {
    id: `wf_mcp_${String(seq)}`,
    name: 'MCP agent',
    trigger: { type: 'manual' },
    entry: 'agent',
    limits: { max_steps: 20 },
    nodes: [
      {
        id: 'agent',
        type: 'agent',
        params: {
          prompt: 'Triage the report',
          output_schema: {
            type: 'object',
            properties: { done: { type: 'boolean' } },
            required: ['done'],
            additionalProperties: false,
          },
          tools: {
            search: {
              description: 'Searches issues.',
              input_schema: schema,
              mcp: { connection, tool: 'search_issues' },
            },
            create: {
              description: 'Opens an issue.',
              input_schema: schema,
              approval: 'none',
              mcp: { connection, tool: 'create_issue' },
            },
          },
        },
        next: null,
      },
    ],
  };
  const checked = validateDefinition(def, catalogs.pack, {
    extension: catalogs.extension,
    agentNode: true,
    mcpTools: true,
  });
  if (!checked.ok) throw new Error(JSON.stringify(checked.errors));
  return def;
}

async function start(def: WorkflowDefinition, pins: Record<string, number>): Promise<string> {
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
      connectionPins: pins,
    });
    if (created.kind !== 'created') throw new Error(created.kind);
    await r.jobs.enqueue(runId);
    return { ok: true };
  });
  return runId;
}

async function drive(runId: string, provider: AiProvider): Promise<void> {
  const lease = await leases.claim();
  if (lease?.runId !== runId) throw new Error(`claimed ${String(lease?.runId)}, wanted ${runId}`);
  await service(provider).runHandler(lease, ctx());
}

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

async function state(runId: string) {
  const steps = await db.pool.query<{
    step_seq: number;
    node_type: string;
    status: string;
    idempotency_key: string | null;
    error: { code: string; message: string } | null;
  }>(
    'SELECT step_seq, node_type, status, idempotency_key, error FROM steps WHERE run_id = $1 ORDER BY step_seq',
    [runId],
  );
  const run = await db.pool.query<{ status: string; error: { code: string } | null }>(
    'SELECT status, error FROM runs WHERE id = $1',
    [runId],
  );
  const stored = await db.pool.query<{ t: string }>(
    `SELECT concat(r::text, string_agg(s::text, '')) AS t
       FROM runs r LEFT JOIN steps s ON s.run_id = r.id WHERE r.id = $1 GROUP BY r.id`,
    [runId],
  );
  return { steps: steps.rows, run: run.rows[0], stored: stored.rows[0]?.t ?? '' };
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
  const base = {
    secrets: true,
    connections: true,
    enforceLimits: false,
    extensionNodeTypes: catalogs.extension?.nodeTypes ?? [],
  };
  const lease = { owner: 'w1', leaseMs: 30_000, heartbeatMs: 5_000, maxReclaims: 10 };
  leases = createLeaseService(
    uow,
    { ...lease, features: declaredFeatures({ ...base, mcp: true }) },
    { log },
  );
  older = createLeaseService(
    uow,
    { ...lease, owner: 'w0', features: declaredFeatures(base) },
    { log },
  );
});
beforeEach(async () => {
  calls.length = 0;
  await db.pool.query(
    `UPDATE jobs SET state = 'done', lease_owner = NULL, lease_expires_at = NULL`,
  );
});
afterAll(async () => {
  await pool.end();
  await db.drop();
});

describe('agent MCP tools in the worker', () => {
  it('REQ-470: only a worker declaring mcp_tools claims a run whose agent calls MCP tools', async () => {
    const v = await put('tracker_claim');
    const runId = await start(definition('tracker_claim'), { tracker_claim: v });
    const required = await db.pool.query<{ required_features: string[] }>(
      'SELECT required_features FROM runs WHERE id = $1',
      [runId],
    );
    expect(required.rows[0]?.required_features).toContain('mcp_tools');
    expect(await older.claim()).toBeNull();
    expect((await leases.claim())?.runId).toBe(runId);
  });

  it("REQ-470: a tool on the pinned version's read-only list is called at once with its url and token, which no stored row holds", async () => {
    const v1 = await put('tracker_ro');
    const runId = await start(definition('tracker_ro'), { tracker_ro: v1 });
    // A later version that marks nothing read-only doesn't change this run.
    await put('tracker_ro', {
      config: { url: SERVER, tools: 'search_issues,create_issue' },
      secrets: { token: 'Bearer rotated' },
    });
    const provider = new ScriptedProvider([callTool('search'), finish]);
    await drive(runId, provider);
    expect(calls).toEqual([
      {
        url: SERVER,
        authorization: TOKEN,
        tool: 'search_issues',
        arguments: { query: 'crash on save' },
        idempotencyKey: null,
      },
    ]);
    const s = await state(runId);
    expect(s.run?.status).toBe('succeeded');
    expect(s.steps.map((r) => [r.step_seq, r.node_type, r.status])).toEqual([
      [1, 'agent', 'succeeded'],
      [2, 'agent_tool', 'succeeded'],
      [3, 'agent', 'succeeded'],
    ]);
    expect(s.stored).not.toContain('mcp-secret-9f3e');
    expect(s.stored).not.toContain(SERVER);
    expect(provider.requests[1]?.messages.at(-1)?.content).toContain('search_issues ok');
  });

  it('REQ-470: any other tool waits for its own approval, then sends once under its step key, despite approval none', async () => {
    const v = await put('tracker_rw');
    const runId = await start(definition('tracker_rw'), { tracker_rw: v });
    await drive(runId, new ScriptedProvider([callTool('create')]));
    let s = await state(runId);
    expect(s.run?.status).toBe('waiting_approval');
    expect(s.steps.at(-1)).toMatchObject({
      step_seq: 2,
      node_type: 'agent_tool',
      status: 'waiting',
      idempotency_key: null,
    });
    expect(calls).toEqual([]);
    expect(await approve(runId)).toBe(2);
    await drive(runId, new ScriptedProvider([finish]));
    expect(calls.map((c) => [c.tool, c.idempotencyKey])).toEqual([['create_issue', `${runId}:2`]]);
    s = await state(runId);
    expect(s.run?.status).toBe('succeeded');
    expect(s.stored).not.toContain('mcp-secret-9f3e');
  });

  it('REQ-470: a disabled connection, another type, a tool off the pinned allowlist or a server the version does not allow fails closed with nothing sent', async () => {
    const cases: [string, () => Promise<number>, string][] = [
      [
        'off_disabled',
        async () => {
          const v = await put('off_disabled');
          await disable('off_disabled');
          return v;
        },
        'connection_disabled',
      ],
      [
        'off_type',
        () => put('off_type', { type: 'bearer', config: {}, secrets: { token: 't' } }),
        'connection_unusable',
      ],
      [
        'off_list',
        () =>
          put('off_list', {
            config: { url: SERVER, tools: 'create_issue', read_only_tools: 'create_issue' },
          }),
        'connection_unusable',
      ],
      [
        'off_origin',
        () => put('off_origin', { origins: ['https://elsewhere.test:443'] }),
        'destination_blocked',
      ],
    ];
    for (const [name, make, code] of cases) {
      const v = await make();
      const runId = await start(definition(name), { [name]: v });
      // With nothing read-only on the pin, approve the parked call first so it gets as far as sending.
      await drive(runId, new ScriptedProvider([callTool('search')]));
      if ((await state(runId)).run?.status === 'waiting_approval') {
        await approve(runId);
        await drive(runId, new ScriptedProvider([]));
      }
      const s = await state(runId);
      expect(s.run?.status, name).toBe('failed');
      expect(s.steps.at(-1)?.error?.code, name).toBe(code);
    }
    expect(calls).toEqual([]);
  });

  it('REQ-470: a run with no pin for the connection, or a pinned version no longer stored, fails as connection_unusable with nothing sent', async () => {
    await put('pin_gone');
    for (const [pins, says] of [
      [{}, 'has no version pinned'],
      [{ pin_gone: 99 }, 'version 99 is no longer stored'],
    ] as const) {
      const runId = await start(definition('pin_gone'), pins);
      await drive(runId, new ScriptedProvider([callTool('search')]));
      // Nothing pinned is read-only, so the call parks first.
      expect((await state(runId)).run?.status).toBe('waiting_approval');
      await approve(runId);
      await drive(runId, new ScriptedProvider([]));
      const s = await state(runId);
      expect(s.run?.status).toBe('failed');
      expect(s.steps.at(-1)?.error).toMatchObject({ code: 'connection_unusable' });
      expect(s.steps.at(-1)?.error?.message).toContain(says);
    }
    expect(calls).toEqual([]);
  });
});
