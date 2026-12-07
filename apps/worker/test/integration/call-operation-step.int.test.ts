import { readFileSync } from 'node:fs';
import { pino } from 'pino';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  createDb,
  createIntegrationRepository,
  createOperationReader,
  createPool,
  createRepositories,
  createUnitOfWork,
  DEFAULT_WORKSPACE_ID,
  type Repositories,
  type UnitOfWork,
} from '@relay/db';
import {
  callOperationExecutor,
  conditionExecutor,
  loadCatalogs,
  retryPolicy,
  validateDefinition,
  type OutboundRequest,
  type OutboundResponse,
  type SideEffectClient,
  type WorkflowDefinition,
} from '@relay/engine';
import { newRunId } from '../../../../test/harness/builders.js';
import { createTestDatabase, type TestDatabase } from '../../../../test/harness/test-db.js';
import type { RunHandlerContext } from '../../src/services/run-handler.js';
import { declaredFeatures, runnableExtensionTypes } from '../../src/compose.js';
import { createLeaseService, type LeaseService } from '../../src/services/lease-service.js';
import { createStepService } from '../../src/services/step-service.js';

// REQ-494 part three, D-1514: a call_operation step through the worker's step service, with the
// operation read from the database and the two checkpoints of a side effect.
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

class Client implements SideEffectClient {
  readonly sent: OutboundRequest[] = [];
  respond: (req: OutboundRequest) => Promise<OutboundResponse> = () =>
    Promise.resolve({ status: 201, body: { id: 'ch_1', paid: true }, replayed: false });
  send(req: OutboundRequest): Promise<OutboundResponse> {
    this.sent.push(req);
    return this.respond(req);
  }
}
let client = new Client();

const ctx = (): RunHandlerContext => ({
  signal: new AbortController().signal,
  log,
  exclusive: (fn) => fn(),
});

let operations: ReturnType<typeof createOperationReader>;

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
      call_operation: callOperationExecutor({ client, operations }),
    },
  });
}

const lease = (owner: string, types: readonly string[]) =>
  createLeaseService(
    uow,
    {
      owner,
      leaseMs: 30_000,
      heartbeatMs: 5_000,
      maxReclaims: 10,
      features: declaredFeatures({
        secrets: false,
        enforceLimits: false,
        extensionNodeTypes: types,
      }),
    },
    { log },
  );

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
  operations = createOperationReader(createDb(p));
  const listed = catalogs.extension?.nodeTypes ?? [];
  leases = lease('w1', runnableExtensionTypes(listed, { operations: true }));
  plain = lease('w0', runnableExtensionTypes(listed, { operations: false }));
  const integrations = createUnitOfWork(createDb(p), (ex) => ({
    integrations: createIntegrationRepository(ex, { workspaceId: DEFAULT_WORKSPACE_ID }),
  }));
  const op = (id: string, method: string, path: string) => ({
    id,
    name: id,
    description: null,
    method,
    path,
    paramsSchema: { type: 'object' },
    outputSchema: {},
    paramsCheck: {
      type: 'object',
      properties: {
        path: {
          type: 'object',
          properties: { id: { type: 'string' } },
          additionalProperties: false,
        },
        body: {
          type: 'object',
          properties: { amount: { type: 'integer', minimum: 1 } },
          additionalProperties: false,
        },
      },
      additionalProperties: false,
    },
    outputCheck: {
      type: 'object',
      properties: { id: { type: 'string' }, paid: { type: 'boolean' } },
      required: ['id'],
    },
    defNames: [],
    tags: [],
    security: [],
  });
  await integrations.transaction(async ({ integrations: repo }) => {
    const r = await repo.reserve('Pay');
    await repo.addVersion({
      name: 'Pay',
      version: r.version,
      openapi: '3.1.0',
      title: 'Pay',
      apiVersion: '1',
      servers: ['https://pay.example.test/v1'],
      specSha256: 'b'.repeat(64),
      sourceUrl: null,
      authSchemes: [],
      skipped: [],
      warnings: [],
      defs: new Map(),
      operations: [
        op('create_charge', 'post', '/charges'),
        op('get_charge', 'get', '/charges/{id}'),
      ],
    });
    return { ok: true as const };
  });
});
beforeEach(async () => {
  client = new Client();
  await db.pool.query(
    `UPDATE jobs SET state = 'done', lease_owner = NULL, lease_expires_at = NULL`,
  );
});
afterAll(async () => {
  await pool.end();
  await db.drop();
});

function definition(call: Record<string, unknown>): WorkflowDefinition {
  seq += 1;
  return {
    id: `wf_call_${String(seq)}`,
    name: 'Call test',
    trigger: { type: 'manual' },
    entry: 'call',
    limits: { max_steps: 10 },
    nodes: [
      {
        id: 'call',
        type: 'call_operation',
        params: { integration: 'Pay', version: 1, ...call },
        next: 'check',
      },
      {
        id: 'check',
        type: 'condition',
        params: { left: '{{nodes.call.output.body.id}}', op: 'equals', right: 'ch_1' },
        on_true: null,
        on_false: null,
      },
    ],
  };
}

const charge = {
  operation: 'create_charge',
  method: 'POST',
  body: { amount: '{{trigger.body.amount}}' },
};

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

async function claim(runId: string) {
  const claimed = await leases.claim();
  if (claimed?.runId !== runId) throw new Error('claimed the wrong run');
  return claimed;
}

async function state(runId: string) {
  const run = await db.pool.query<{ status: string; error: { code: string } | null }>(
    'SELECT status, error FROM runs WHERE id = $1',
    [runId],
  );
  const steps = await db.pool.query<{
    step_seq: number;
    status: string;
    idempotency_key: string | null;
    output: unknown;
    attempts: unknown;
  }>(
    'SELECT step_seq, status, idempotency_key, output, attempts FROM steps WHERE run_id = $1 ORDER BY step_seq',
    [runId],
  );
  return { run: run.rows[0], steps: steps.rows };
}

describe('call_operation in the worker (REQ-494 part three)', () => {
  it('REQ-494: only a worker that can read operations claims a run holding call_operation', async () => {
    const runId = await queue(definition(charge), { amount: 5 });
    const required = await db.pool.query<{ required_features: string[] }>(
      'SELECT required_features FROM runs WHERE id = $1',
      [runId],
    );
    expect(required.rows[0]?.required_features).toEqual(['call_operation_step']);
    expect(await plain.claim()).toBeNull();
    expect((await leases.claim())?.runId).toBe(runId);
  });

  it('REQ-494: a write commits its dispatching row and key first, sends typed values, and hands the body on', async () => {
    const runId = await queue(definition(charge), { amount: 5 });
    const seen: unknown[] = [];
    client.respond = async () => {
      const rows = await db.pool.query(
        'SELECT status, idempotency_key FROM steps WHERE run_id = $1',
        [runId],
      );
      seen.push(...rows.rows.map((row: unknown) => row));
      return { status: 201, body: { id: 'ch_1', paid: true }, replayed: false };
    };
    await service().runHandler(await claim(runId), ctx());
    expect(seen).toEqual([{ status: 'dispatching', idempotency_key: `${runId}:1` }]);
    expect(client.sent).toEqual([
      {
        method: 'POST',
        url: 'https://pay.example.test/v1/charges',
        headers: {},
        body: { amount: 5 },
        idempotencyKey: `${runId}:1`,
      },
    ]);
    const s = await state(runId);
    expect(s.run?.status).toBe('succeeded');
    expect(s.steps[0]?.output).toEqual({ status: 201, body: { id: 'ch_1', paid: true } });
    expect(s.steps[1]?.output).toMatchObject({ result: true });
  });

  it('REQ-494: a write reclaimed after a crash mid-call is sent again with its stored key, once', async () => {
    const runId = await queue(definition(charge), { amount: 5 });
    const crashed = await claim(runId);
    client.respond = () => Promise.reject(new Error('worker killed mid-call'));
    await expect(service().runHandler(crashed, ctx())).rejects.toThrow('worker killed mid-call');
    expect((await state(runId)).steps).toMatchObject([
      { step_seq: 1, status: 'dispatching', idempotency_key: `${runId}:1` },
    ]);
    await db.pool.query(
      `UPDATE jobs SET lease_expires_at = now() - interval '1 second' WHERE run_id = $1`,
      [runId],
    );
    client = new Client();
    client.respond = (req) =>
      Promise.resolve({
        status: 201,
        body: { id: 'ch_1' },
        replayed: req.idempotencyKey === `${runId}:1`,
      });
    await service().runHandler(await claim(runId), ctx());
    const s = await state(runId);
    expect(client.sent.map((r) => r.idempotencyKey)).toEqual([`${runId}:1`]);
    expect(s.run?.status).toBe('succeeded');
    expect(s.steps[0]?.attempts).toEqual([{ kind: 'http_call', status: 201, replayed: true }]);
  });

  it('REQ-494: a read has no key and no dispatching row', async () => {
    const runId = await queue(
      definition({ operation: 'get_charge', method: 'GET', path: { id: 'ch_1' } }),
      {},
    );
    await service().runHandler(await claim(runId), ctx());
    const s = await state(runId);
    expect(client.sent).toEqual([
      { method: 'GET', url: 'https://pay.example.test/v1/charges/ch_1', headers: {} },
    ]);
    expect(s.steps[0]).toMatchObject({ status: 'succeeded', idempotency_key: null });
  });

  it('REQ-494: values that fail the check end the run failed with invalid_params and send nothing', async () => {
    const runId = await queue(definition(charge), { amount: 0 });
    await service().runHandler(await claim(runId), ctx());
    const s = await state(runId);
    expect(client.sent).toEqual([]);
    expect(s.run).toMatchObject({ status: 'failed', error: { code: 'invalid_params' } });
  });
});
