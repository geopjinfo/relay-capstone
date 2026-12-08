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
  sheetsFindRowsExecutor,
  sheetsUpdateRowExecutor,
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

// REQ-473 part five, D-1661: the Sheets find and update steps through the worker's step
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
const SHEET_ID = '1BxiMVs0XRA5nFMdKvBdBZjgmUUqptlbs74OgvE2upms';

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
    body: { spreadsheetId: SHEET_ID, totalUpdatedCells: 1 },
    replayed: false,
  };
  // The step row as the send saw it: the dispatching checkpoint must already hold the key.
  readonly atSend: unknown[] = [];
  /** Answers given before `answer`, in order. */
  readonly queue: OutboundResponse[] = [];
  readonly dispatchingAtSend: number[] = [];
  async send(req: OutboundRequest): Promise<OutboundResponse> {
    this.sent.push(req);
    const row = await db.pool.query<{ status: string; idempotency_key: string | null }>(
      'SELECT status, idempotency_key FROM steps WHERE idempotency_key = $1',
      [req.idempotencyKey ?? null],
    );
    this.atSend.push(row.rows[0]);
    const open = await db.pool.query<{ status: string }>(
      // Only the run now executing: earlier tests' runs have ended.
      "SELECT s.status FROM steps s JOIN runs r ON r.id = s.run_id WHERE s.status = 'dispatching' AND r.status = 'running'",
    );
    this.dispatchingAtSend.push(open.rows.length);
    const fail = this.fail;
    this.fail = null;
    if (fail !== null) throw fail;
    return this.queue.shift() ?? this.answer;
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
      sheets_find_rows: sheetsFindRowsExecutor({ client }),
      sheets_update_row: sheetsUpdateRowExecutor({ client }),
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
      allowedOrigins: p.origins ?? ['https://sheets.googleapis.com:443'],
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

function post(connection: string, type = 'sheets_update_row'): WorkflowDefinition {
  seq += 1;
  const auth = { authorization: { $connection: connection } };
  const params =
    type === 'sheets_update_row'
      ? {
          auth,
          spreadsheet_id: SHEET_ID,
          sheet: 'Tickets',
          row: '4',
          columns: { C: '{{trigger.body.score}}' },
        }
      : {
          auth,
          spreadsheet_id: SHEET_ID,
          sheet: 'Tickets',
          match: { A: '{{trigger.body.ticket}}' },
        };
  const def: WorkflowDefinition = {
    id: `wf_sheets_${String(seq)}`,
    name: 'Sheets',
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

describe('sheets find and update through the worker', () => {
  it('REQ-473: a find reads with the pinned token, sends no step key and stores only the reference', async () => {
    const v = await put('sheets_token', { type: 'bearer', secrets: { token: 'ya29Secret.1' } });
    client.queue.push({
      status: 200,
      body: { sheets: [{ properties: { title: 'Tickets', gridProperties: { rowCount: 1000 } } }] },
      replayed: false,
    });
    client.answer = {
      status: 200,
      body: { range: "'Tickets'!A1:Z1000", values: [['Ticket'], ['T-42', 'open']] },
      replayed: false,
    };
    const runId = await trigger(post('sheets_token', 'sheets_find_rows'), { sheets_token: v });
    const { step, run } = await runOnce(runId);
    expect(step?.error).toBeNull();
    expect(run?.status).toBe('succeeded');
    expect(client.sent).toHaveLength(2);
    expect(client.sent[1]?.method).toBe('GET');
    expect(client.sent[1]?.url).toContain('/values/');
    expect(client.sent[0]?.headers).toEqual({ authorization: 'Bearer ya29Secret.1' });
    expect(client.sent[0]?.idempotencyKey).toBeUndefined();
    // A read writes no dispatching checkpoint: no step row is dispatching at the send.
    expect(client.dispatchingAtSend).toEqual([0, 0]);
    expect(JSON.stringify(step?.resolved_input)).not.toContain('ya29Secret');
    const row = await db.pool.query<{ idempotency_key: string | null; output: unknown }>(
      'SELECT idempotency_key, output FROM steps WHERE run_id = $1',
      [runId],
    );
    expect(row.rows[0]).toEqual({
      idempotency_key: null,
      output: {
        count: 1,
        truncated: false,
        rows: [{ row: 2, values: { A: 'T-42', B: 'open' } }],
      },
    });
  });

  it('REQ-473: an update sends the step key after its dispatching checkpoint', async () => {
    const v = await put('sheets_token_2', {
      type: 'bearer',
      secrets: { token: 'ya29Secret.2' },
    });
    const runId = await trigger(post('sheets_token_2'), { sheets_token_2: v });
    const { step, run } = await runOnce(runId);
    expect(step?.error).toBeNull();
    expect(run?.status).toBe('succeeded');
    expect(client.sent).toEqual([
      {
        method: 'POST',
        url: `https://sheets.googleapis.com/v4/spreadsheets/${SHEET_ID}/values:batchUpdate`,
        headers: { authorization: 'Bearer ya29Secret.2' },
        body: {
          valueInputOption: 'RAW',
          data: [{ range: "'Tickets'!C4", majorDimension: 'ROWS', values: [[7]] }],
        },
        idempotencyKey: `${runId}:1`,
      },
    ]);
    expect(client.atSend).toEqual([{ status: 'dispatching', idempotency_key: `${runId}:1` }]);
  });

  it("REQ-473: a connection that doesn't allow sheets.googleapis.com blocks a find too", async () => {
    const v = await put('other_token', {
      type: 'bearer',
      secrets: { token: 'ya29Other' },
      origins: ['https://docs.google.com:443'],
    });
    const runId = await trigger(post('other_token', 'sheets_find_rows'), { other_token: v });
    const { step, run } = await runOnce(runId);
    expect(step?.error?.code).toBe('destination_blocked');
    expect(run?.status).toBe('failed');
    expect(client.sent).toEqual([]);
  });

  it("REQ-473: a connection that doesn't allow sheets.googleapis.com blocks an update too", async () => {
    const v = await put('other_token_2', {
      type: 'bearer',
      secrets: { token: 'ya29Other' },
      origins: ['https://docs.google.com:443'],
    });
    const runId = await trigger(post('other_token_2'), { other_token_2: v });
    const { step, run } = await runOnce(runId);
    expect(step?.error?.code).toBe('destination_blocked');
    expect(run?.status).toBe('failed');
    expect(client.sent).toEqual([]);
  });

  it('REQ-473: a worker with the extension catalog declares sheets_find_update_steps', () => {
    expect(
      declaredFeatures({
        secrets: true,
        connections: true,
        enforceLimits: false,
        extensionNodeTypes: runnableExtensionTypes(catalogs.extension?.nodeTypes ?? [], {
          operations: false,
        }),
      }),
    ).toContain('sheets_find_update_steps');
  });
});
