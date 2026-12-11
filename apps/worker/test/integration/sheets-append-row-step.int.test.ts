import { readFileSync } from 'node:fs';
import { pino } from 'pino';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createLocalSecretCipher } from '@relay/clients';
import {
  createConnectionReader,
  createConnectionRepository,
  createConnectionTokenRepository,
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
  sheetsAppendRowExecutor,
  UpstreamError,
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
import { createOAuth2Tokens, type FetchToken } from '../../src/services/oauth2-tokens.js';
import { createLeaseService, type LeaseService } from '../../src/services/lease-service.js';
import type { RunHandlerContext } from '../../src/services/run-handler.js';
import { createStepService } from '../../src/services/step-service.js';

// REQ-487 part two, D-1536: a sheets_append_row step through the worker's step service, its
// token from a pinned OAuth2 connection that must allow the Sheets origin, with a side effect's
// two checkpoints and one refresh after a 401.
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
const SHEETS = 'https://sheets.googleapis.com:443';
let tokenCalls = 0;
const fetchToken: FetchToken = () => {
  tokenCalls += 1;
  return Promise.resolve({ accessToken: `ya29-${String(tokenCalls)}`, expiresInSeconds: 3_600 });
};

let db: TestDatabase;
let pool: { end(): Promise<void> };
let kysely: ReturnType<typeof createDb>;
let uow: UnitOfWork<Repositories>;
let leases: LeaseService;
let seq = 0;

class Client implements SideEffectClient {
  readonly sent: OutboundRequest[] = [];
  /** Answers 401 to this many sends first, as Google does for a revoked token. */
  refuse = 0;
  answer: OutboundResponse = {
    status: 200,
    body: { spreadsheetId: SHEET_ID, updates: { updatedRange: 'Leads!A7:B7', updatedRows: 1 } },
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
    if (this.sent.length <= this.refuse)
      throw new UpstreamError('upstream_http', 'permanent', 'upstream answered 401', {
        status: 401,
      });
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
    executors: { sheets_append_row: sheetsAppendRowExecutor({ client }) },
    connections: createConnectionResolver({
      uow: createUnitOfWork(kysely, (ex) => ({
        secretReads: createSecretReader(ex),
        connectionReads: createConnectionReader(ex),
      })),
      cipher: createLocalSecretCipher(KEK),
      tokens: createOAuth2Tokens({
        uow: createUnitOfWork(kysely, (ex) => ({
          connectionTokens: createConnectionTokenRepository(ex),
        })),
        cipher: createLocalSecretCipher(KEK),
        fetchToken,
        owner: 'w1',
        log,
        pollMs: 20,
      }),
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
      allowedOrigins: p.origins ?? [SHEETS],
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

function post(connection: string): WorkflowDefinition {
  seq += 1;
  const def: WorkflowDefinition = {
    id: `wf_sheets_${String(seq)}`,
    name: 'Log to Sheets',
    trigger: { type: 'manual' },
    entry: 'log',
    limits: { max_steps: 5 },
    nodes: [
      {
        id: 'log',
        type: 'sheets_append_row',
        params: {
          auth: { authorization: { $connection: connection } },
          spreadsheet_id: SHEET_ID,
          sheet: 'Leads',
          columns: { A: '{{trigger.body.ticket}}', B: '{{trigger.body.score}}' },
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
  tokenCalls = 0;
  await db.pool.query(
    `UPDATE jobs SET state = 'done', lease_owner = NULL, lease_expires_at = NULL`,
  );
});
afterAll(async () => {
  await pool.end();
  await db.drop();
});

const oauth = (name: string, origins?: readonly string[]) =>
  put(name, {
    type: 'oauth2_client_credentials',
    config: {
      token_url: 'https://oauth2.example.test/token',
      client_id: 'relay',
      client_auth: 'basic',
    },
    secrets: { client_secret: 'client-secret-1' },
    ...(origins === undefined ? {} : { origins }),
  });

const URL_SENT =
  `https://sheets.googleapis.com/v4/spreadsheets/${SHEET_ID}/values/` +
  `${encodeURIComponent("'Leads'!A1")}:append?valueInputOption=RAW&insertDataOption=INSERT_ROWS`;

describe('sheets_append_row through the worker', () => {
  it('REQ-487: appends a row with the token of a pinned OAuth2 connection, keyed {run_id}:{step_seq}, and stores only the reference', async () => {
    const v = await oauth('google_sheets');
    const runId = await trigger(post('google_sheets'), { google_sheets: v });
    const { step, run } = await runOnce(runId);
    expect(step?.error).toBeNull();
    expect(run?.status).toBe('succeeded');
    expect(client.sent).toEqual([
      {
        method: 'POST',
        url: URL_SENT,
        headers: { authorization: 'Bearer ya29-1' },
        body: { majorDimension: 'ROWS', values: [['T-42', 7]] },
        idempotencyKey: `${runId}:1`,
      },
    ]);
    expect(client.atSend).toEqual([{ status: 'dispatching', idempotency_key: `${runId}:1` }]);
    expect(JSON.stringify(step?.resolved_input)).not.toContain('ya29');
    expect(step?.resolved_input['auth']).toEqual({
      authorization: { $connection: 'google_sheets' },
    });
    const row = await db.pool.query<{ idempotency_key: string; output: unknown }>(
      'SELECT idempotency_key, output FROM steps WHERE run_id = $1',
      [runId],
    );
    expect(row.rows[0]).toEqual({
      idempotency_key: `${runId}:1`,
      output: { spreadsheet_id: SHEET_ID, updated_range: 'Leads!A7:B7', updated_rows: 1 },
    });
  });

  it('REQ-487: a token Sheets refuses with a 401 is refreshed and the row sent once more with the same key', async () => {
    const v = await oauth('google_sheets_2');
    client.refuse = 1;
    const runId = await trigger(post('google_sheets_2'), { google_sheets_2: v });
    const { step, run } = await runOnce(runId);
    expect(run?.status).toBe('succeeded');
    expect(client.sent.map((r) => r.headers['authorization'])).toEqual([
      'Bearer ya29-1',
      'Bearer ya29-2',
    ]);
    expect(client.sent.map((r) => r.idempotencyKey)).toEqual([`${runId}:1`, `${runId}:1`]);
    expect(JSON.stringify(step)).not.toContain('ya29');
  });

  it("REQ-487: a connection that doesn't allow the Sheets origin fails as destination_blocked and sends nothing", async () => {
    const v = await oauth('other_google', ['https://www.googleapis.com:443']);
    const runId = await trigger(post('other_google'), { other_google: v });
    const { step, run } = await runOnce(runId);
    expect(step?.error?.code).toBe('destination_blocked');
    expect(step?.error?.message).toContain('sheets.googleapis.com');
    expect(run?.status).toBe('failed');
    expect(client.sent).toEqual([]);
    expect(tokenCalls).toBe(0);
  });

  it('REQ-487: a worker with the extension catalog declares sheets_append_row_step', () => {
    expect(
      declaredFeatures({
        secrets: true,
        connections: true,
        enforceLimits: false,
        extensionNodeTypes: runnableExtensionTypes(catalogs.extension?.nodeTypes ?? [], {
          operations: false,
        }),
      }),
    ).toContain('sheets_append_row_step');
  });
});
