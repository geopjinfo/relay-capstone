import { createHmac } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { pino } from 'pino';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createLocalSecretCipher } from '@relay/clients';
import {
  createConnectionReader,
  createConnectionRepository,
  createDb,
  createIntegrationRepository,
  createOperationReader,
  createPool,
  createRepositories,
  createSecretReader,
  createSecretRepository,
  createUnitOfWork,
  DEFAULT_WORKSPACE_ID,
  type ConnectionType,
  type Repositories,
  type UnitOfWork,
} from '@relay/db';
import {
  callOperationExecutor,
  connectionSecretRef,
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
import { declaredFeatures, runnableExtensionTypes } from '../../src/compose.js';
import { createConnectionResolver } from '../../src/services/connection-resolver.js';
import { createLeaseService, type LeaseService } from '../../src/services/lease-service.js';
import type { RunHandlerContext } from '../../src/services/run-handler.js';
import { createStepService } from '../../src/services/step-service.js';

// REQ-494 part three B, D-1516: connection credentials in a call_operation's auth, checked against
// the pinned operation's server rather than any url the author wrote.
const catalogs = loadCatalogs(
  JSON.parse(
    readFileSync(new URL('../../../../pack/data/node_catalog.json', import.meta.url), 'utf8'),
  ),
  { extension: true },
);
const log = pino({ level: 'silent' });
const KEK = Buffer.alloc(32, 7);
const WS = DEFAULT_WORKSPACE_ID;
const SERVER = 'https://pay.example.test';

let db: TestDatabase;
let pool: { end(): Promise<void> };
let kysely: ReturnType<typeof createDb>;
let uow: UnitOfWork<Repositories>;
let leases: LeaseService;
let operations: ReturnType<typeof createOperationReader>;
let seq = 0;

class Client implements SideEffectClient {
  readonly sent: OutboundRequest[] = [];
  send(req: OutboundRequest): Promise<OutboundResponse> {
    this.sent.push(req);
    return Promise.resolve({ status: 201, body: { id: 'ch_1' }, replayed: false });
  }
}
let client = new Client();

const ctx = (): RunHandlerContext => ({
  signal: new AbortController().signal,
  log,
  exclusive: (fn) => fn(),
});

function service(readsOperations = true) {
  return createStepService({
    enforceLimits: false,
    uow,
    catalog: catalogs.pack,
    extension: catalogs.extension,
    stepCeiling: 1_000,
    retry: retryPolicy({ httpMaxRetries: 0, retryBaseMs: 2_000, retryCapMs: 30_000 }),
    random: () => 0.5,
    executors: { call_operation: callOperationExecutor({ client, operations }) },
    connections: createConnectionResolver({
      uow: createUnitOfWork(kysely, (ex) => ({
        secretReads: createSecretReader(ex),
        connectionReads: createConnectionReader(ex),
      })),
      cipher: createLocalSecretCipher(KEK),
      ...(readsOperations ? { operations } : {}),
    }),
  });
}

interface Put {
  readonly type: ConnectionType;
  readonly config?: Record<string, string>;
  readonly secrets: Record<string, string>;
  readonly origins?: readonly string[];
}

/** Adds the next version of `name`, sealed as the api's put does (D-1270). */
async function put(name: string, p: Put): Promise<number> {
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
      type: p.type,
      config: p.config ?? {},
      allowedOrigins: p.origins ?? [`${SERVER}:443`],
      secrets: {
        kind: 'own',
        ciphertext: cipher.seal(
          dataKey,
          connectionSecretRef(WS, name, version),
          JSON.stringify(p.secrets),
        ),
      },
    });
    return { ok: true, version: added.version };
  });
  return res.version;
}

function charge(auth: Record<string, unknown>): WorkflowDefinition {
  seq += 1;
  const def: WorkflowDefinition = {
    id: `wf_call_auth_${String(seq)}`,
    name: 'Call with auth',
    trigger: { type: 'manual' },
    entry: 'call',
    limits: { max_steps: 5 },
    nodes: [
      {
        id: 'call',
        type: 'call_operation',
        params: {
          integration: 'Pay',
          version: 1,
          operation: 'create_charge',
          method: 'POST',
          body: { amount: 5 },
          auth,
        },
        next: null,
      },
    ],
  };
  const checked = validateDefinition(def, catalogs.pack, {
    extension: catalogs.extension,
    connections: true,
  });
  if (!checked.ok) throw new Error(JSON.stringify(checked.errors));
  return def;
}

async function trigger(def: WorkflowDefinition, pins: Record<string, number>): Promise<string> {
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

async function runOnce(runId: string, readsOperations = true) {
  const lease = await leases.claim();
  if (lease?.runId !== runId) throw new Error('claimed the wrong run');
  await service(readsOperations).runHandler(lease, ctx());
  const step = await db.pool.query<{
    status: string;
    resolved_input: Record<string, unknown>;
    error: { code: string; message: string } | null;
  }>('SELECT status, resolved_input, error FROM steps WHERE run_id = $1', [runId]);
  const run = await db.pool.query<{ status: string }>('SELECT status FROM runs WHERE id = $1', [
    runId,
  ]);
  return { step: step.rows[0], run: run.rows[0] };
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
  operations = createOperationReader(kysely);
  leases = createLeaseService(
    uow,
    {
      owner: 'w1',
      leaseMs: 30_000,
      heartbeatMs: 5_000,
      maxReclaims: 10,
      features: declaredFeatures({
        secrets: true,
        connections: true,
        enforceLimits: false,
        extensionNodeTypes: runnableExtensionTypes(catalogs.extension?.nodeTypes ?? [], {
          operations: true,
        }),
      }),
    },
    { log },
  );
  const integrations = createUnitOfWork(kysely, (ex) => ({
    integrations: createIntegrationRepository(ex, { workspaceId: WS }),
  }));
  await integrations.transaction(async ({ integrations: repo }) => {
    const r = await repo.reserve('Pay');
    await repo.addVersion({
      name: 'Pay',
      version: r.version,
      openapi: '3.1.0',
      title: 'Pay',
      apiVersion: '1',
      servers: [`${SERVER}/v1`],
      specSha256: 'c'.repeat(64),
      sourceUrl: null,
      authSchemes: [],
      skipped: [],
      warnings: [],
      defs: new Map(),
      operations: [
        {
          id: 'create_charge',
          name: 'create_charge',
          description: null,
          method: 'post',
          path: '/charges',
          paramsSchema: { type: 'object' },
          outputSchema: {},
          // The spec's own check: auth headers are not part of it.
          paramsCheck: {
            type: 'object',
            properties: { body: { type: 'object' } },
            additionalProperties: false,
          },
          outputCheck: {},
          defNames: [],
          tags: [],
          security: [],
        },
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

describe('call_operation auth from connections', () => {
  it('REQ-494: a bearer connection in auth is sent to the operation server, and stored input keeps the reference', async () => {
    const v = await put('pay_key', { type: 'bearer', secrets: { token: 'tok-pay-1' } });
    const runId = await trigger(charge({ Authorization: { $connection: 'pay_key' } }), {
      pay_key: v,
    });
    const { step, run } = await runOnce(runId);
    expect(step?.error).toBeNull();
    expect(run?.status).toBe('succeeded');
    expect(client.sent).toHaveLength(1);
    expect(client.sent[0]?.url).toBe(`${SERVER}/v1/charges`);
    expect(client.sent[0]?.headers['authorization']).toBe('Bearer tok-pay-1');
    expect(JSON.stringify(step?.resolved_input)).not.toContain('tok-pay-1');
  });

  it("REQ-494: a connection that doesn't allow the operation server fails as destination_blocked and sends nothing", async () => {
    const v = await put('other_key', {
      type: 'bearer',
      secrets: { token: 'tok-other' },
      origins: ['https://elsewhere.example.test:443'],
    });
    const runId = await trigger(charge({ Authorization: { $connection: 'other_key' } }), {
      other_key: v,
    });
    const { step } = await runOnce(runId);
    expect(step?.error?.code).toBe('destination_blocked');
    expect(step?.error?.message).toContain('pay.example.test');
    expect(client.sent).toEqual([]);
  });

  it('REQ-494: an hmac connection in auth signs the exact body that goes out', async () => {
    const v = await put('pay_sign', {
      type: 'hmac',
      config: { header: 'X-Signature', algorithm: 'sha256', encoding: 'hex' },
      secrets: { secret: 'sign-key-1' },
    });
    const runId = await trigger(charge({ 'X-Signature': { $connection: 'pay_sign' } }), {
      pay_sign: v,
    });
    const { run } = await runOnce(runId);
    expect(run?.status).toBe('succeeded');
    const req = client.sent[0];
    expect(req?.rawBody).toBe('{"amount":5}');
    expect(req?.body).toBeUndefined();
    expect(req?.headers['x-signature']).toBe(
      createHmac('sha256', 'sign-key-1').update('{"amount":5}').digest('hex'),
    );
  });

  it("REQ-494: a worker whose resolver can't read operations fails the step as connection_unusable", async () => {
    const v = await put('pay_key2', { type: 'bearer', secrets: { token: 'tok-pay-2' } });
    const runId = await trigger(charge({ Authorization: { $connection: 'pay_key2' } }), {
      pay_key2: v,
    });
    const { step } = await runOnce(runId, false);
    expect(step?.error?.code).toBe('connection_unusable');
    expect(client.sent).toEqual([]);
  });
});
