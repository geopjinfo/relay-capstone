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
  DEFAULT_WORKSPACE_ID,
  type ConnectionType,
  type Repositories,
  type UnitOfWork,
} from '@relay/db';
import {
  connectionSecretRef,
  loadCatalogs,
  retryPolicy,
  airtableFindRecordsExecutor,
  airtableUpdateRecordExecutor,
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

// REQ-473 part three, D-1539: the Airtable find and update steps through the worker's step
// service: a find is a read with no step key, an update a side effect with both checkpoints.
const catalogs = loadCatalogs(
  JSON.parse(
    readFileSync(new URL('../../../../pack/data/node_catalog.json', import.meta.url), 'utf8'),
  ),
  { extension: true },
);
const log = pino({ level: 'silent' });
const KEK = Buffer.alloc(32, 9);
const WS = DEFAULT_WORKSPACE_ID;
const BASE = 'appAbCdEfGhIjKlMn';
const REC = 'recAbCdEfGhIjKlMn';

let db: TestDatabase;
let pool: { end(): Promise<void> };
let kysely: ReturnType<typeof createDb>;
let uow: UnitOfWork<Repositories>;
let leases: LeaseService;
let seq = 0;

class Client implements SideEffectClient {
  readonly sent: OutboundRequest[] = [];
  /** Throws this on the next send instead of answering, once. */
  fail: Error | null = null;
  answer: OutboundResponse = {
    status: 200,
    body: { id: REC, fields: {} },
    replayed: false,
  };
  // The step row as the send saw it: the dispatching checkpoint must already hold the key.
  readonly atSend: unknown[] = [];
  async send(req: OutboundRequest): Promise<OutboundResponse> {
    this.sent.push(req);
    const row = await db.pool.query<{ status: string; idempotency_key: string | null }>(
      'SELECT status, idempotency_key FROM steps WHERE idempotency_key = $1',
      [req.idempotencyKey ?? null],
    );
    this.atSend.push(row.rows[0]);
    const fail = this.fail;
    this.fail = null;
    if (fail !== null) throw fail;
    return this.answer;
  }
}
let client = new Client();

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
      airtable_find_records: airtableFindRecordsExecutor({ client }),
      airtable_update_record: airtableUpdateRecordExecutor({ client }),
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

interface Put {
  readonly type: ConnectionType;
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
      config: {},
      allowedOrigins: p.origins ?? ['https://api.airtable.com:443'],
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

function post(connection: string, type = 'airtable_update_record'): WorkflowDefinition {
  seq += 1;
  const auth = { authorization: { $connection: connection } };
  const params =
    type === 'airtable_update_record'
      ? {
          auth,
          base_id: BASE,
          table: 'Tickets',
          record_id: REC,
          fields: { Score: '{{trigger.body.score}}' },
        }
      : { auth, base_id: BASE, table: 'Tickets', match: { Ticket: '{{trigger.body.ticket}}' } };
  const def: WorkflowDefinition = {
    id: `wf_airtable_${String(seq)}`,
    name: 'Airtable',
    trigger: { type: 'manual' },
    entry: 'step',
    limits: { max_steps: 5 },
    nodes: [{ id: 'step', type, params, next: null }],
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
      input: { ticket: 'T-42', score: 7 },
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

async function runOnce(runId: string) {
  const lease = await leases.claim();
  if (lease?.runId !== runId) throw new Error('claimed the wrong run');
  await service().runHandler(lease, ctx());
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
          operations: false,
        }),
      }),
    },
    { log },
  );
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

describe('airtable find and update through the worker', () => {
  it('REQ-473: a find reads with the pinned token, sends no step key and stores only the reference', async () => {
    const v = await put('airtable_pat', { type: 'bearer', secrets: { token: 'patSecret.1' } });
    client.answer = {
      status: 200,
      body: {
        records: [{ id: REC, createdTime: '2026-12-08T04:00:00.000Z', fields: { Ticket: 'T-42' } }],
      },
      replayed: false,
    };
    const runId = await trigger(post('airtable_pat', 'airtable_find_records'), { airtable_pat: v });
    const { step, run } = await runOnce(runId);
    expect(step?.error).toBeNull();
    expect(run?.status).toBe('succeeded');
    expect(client.sent).toHaveLength(1);
    expect(client.sent[0]?.method).toBe('GET');
    expect(client.sent[0]?.headers).toEqual({ authorization: 'Bearer patSecret.1' });
    expect(client.sent[0]?.idempotencyKey).toBeUndefined();
    // A read writes no dispatching checkpoint, so no keyed step row exists at the send.
    expect(client.atSend).toEqual([undefined]);
    expect(JSON.stringify(step?.resolved_input)).not.toContain('patSecret');
    const row = await db.pool.query<{ idempotency_key: string | null; output: unknown }>(
      'SELECT idempotency_key, output FROM steps WHERE run_id = $1',
      [runId],
    );
    expect(row.rows[0]).toEqual({
      idempotency_key: null,
      output: {
        count: 1,
        truncated: false,
        records: [
          { id: REC, created_time: '2026-12-08T04:00:00.000Z', fields: { Ticket: 'T-42' } },
        ],
      },
    });
  });

  it('REQ-473: an update sends the step key after its dispatching checkpoint', async () => {
    const v = await put('airtable_pat_2', { type: 'bearer', secrets: { token: 'patSecret.2' } });
    const runId = await trigger(post('airtable_pat_2'), { airtable_pat_2: v });
    const { step, run } = await runOnce(runId);
    expect(step?.error).toBeNull();
    expect(run?.status).toBe('succeeded');
    expect(client.sent).toEqual([
      {
        method: 'PATCH',
        url: `https://api.airtable.com/v0/${BASE}/Tickets/${REC}`,
        headers: { authorization: 'Bearer patSecret.2' },
        body: { fields: { Score: 7 }, typecast: false },
        idempotencyKey: `${runId}:1`,
      },
    ]);
    expect(client.atSend).toEqual([{ status: 'dispatching', idempotency_key: `${runId}:1` }]);
  });

  it("REQ-473: a connection that doesn't allow api.airtable.com blocks a find too", async () => {
    const v = await put('other_pat', {
      type: 'bearer',
      secrets: { token: 'patOther' },
      origins: ['https://airtable.com:443'],
    });
    const runId = await trigger(post('other_pat', 'airtable_find_records'), { other_pat: v });
    const { step, run } = await runOnce(runId);
    expect(step?.error?.code).toBe('destination_blocked');
    expect(run?.status).toBe('failed');
    expect(client.sent).toEqual([]);
  });

  it('REQ-473: a worker with the extension catalog declares airtable_find_update_steps', () => {
    expect(
      declaredFeatures({
        secrets: true,
        connections: true,
        enforceLimits: false,
        extensionNodeTypes: runnableExtensionTypes(catalogs.extension?.nodeTypes ?? [], {
          operations: false,
        }),
      }),
    ).toContain('airtable_find_update_steps');
  });
});
