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
  slackMessageExecutor,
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

// REQ-487, D-1535: a slack_message step through the worker's step service, its bot token opened
// from a pinned bearer connection that must allow Slack's origin, with a side effect's two
// checkpoints.
const catalogs = loadCatalogs(
  JSON.parse(
    readFileSync(new URL('../../../../pack/data/node_catalog.json', import.meta.url), 'utf8'),
  ),
  { extension: true },
);
const log = pino({ level: 'silent' });
const KEK = Buffer.alloc(32, 9);
const WS = DEFAULT_WORKSPACE_ID;

let db: TestDatabase;
let pool: { end(): Promise<void> };
let kysely: ReturnType<typeof createDb>;
let uow: UnitOfWork<Repositories>;
let leases: LeaseService;
let seq = 0;

class Client implements SideEffectClient {
  readonly sent: OutboundRequest[] = [];
  answer: OutboundResponse = {
    status: 200,
    body: { ok: true, channel: 'C024BE91L', ts: '1700000000.000100' },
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
    executors: { slack_message: slackMessageExecutor({ client }) },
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
      allowedOrigins: p.origins ?? ['https://slack.com:443'],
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
    id: `wf_slack_${String(seq)}`,
    name: 'Post to Slack',
    trigger: { type: 'manual' },
    entry: 'post',
    limits: { max_steps: 5 },
    nodes: [
      {
        id: 'post',
        type: 'slack_message',
        params: {
          auth: { authorization: { $connection: connection } },
          channel: '#ops',
          text: 'Ticket {{trigger.body.ticket}} is done',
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
      input: { ticket: 'T-42' },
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

describe('slack_message through the worker', () => {
  it('REQ-487: posts to Slack with the bot token from a pinned bearer connection, keyed {run_id}:{step_seq}, and stores only the reference', async () => {
    const v = await put('slack_bot', { type: 'bearer', secrets: { token: 'xoxb-secret-1' } });
    const runId = await trigger(post('slack_bot'), { slack_bot: v });
    const { step, run } = await runOnce(runId);
    expect(step?.error).toBeNull();
    expect(run?.status).toBe('succeeded');
    expect(client.sent).toEqual([
      {
        method: 'POST',
        url: 'https://slack.com/api/chat.postMessage',
        headers: { authorization: 'Bearer xoxb-secret-1' },
        body: { channel: '#ops', text: 'Ticket T-42 is done' },
        idempotencyKey: `${runId}:1`,
      },
    ]);
    expect(JSON.stringify(step?.resolved_input)).not.toContain('xoxb-secret-1');
    expect(step?.resolved_input['auth']).toEqual({ authorization: { $connection: 'slack_bot' } });
    expect(client.atSend).toEqual([{ status: 'dispatching', idempotency_key: `${runId}:1` }]);
    // The result checkpoint kept the key.
    const row = await db.pool.query<{ idempotency_key: string; output: unknown }>(
      'SELECT idempotency_key, output FROM steps WHERE run_id = $1',
      [runId],
    );
    expect(row.rows[0]).toEqual({
      idempotency_key: `${runId}:1`,
      output: { channel: 'C024BE91L', ts: '1700000000.000100' },
    });
  });

  it("REQ-487: a connection that doesn't allow slack.com fails as destination_blocked and posts nothing", async () => {
    const v = await put('wrong_bot', {
      type: 'bearer',
      secrets: { token: 'xoxb-other' },
      origins: ['https://hooks.example.test:443'],
    });
    const runId = await trigger(post('wrong_bot'), { wrong_bot: v });
    const { step, run } = await runOnce(runId);
    expect(step?.error?.code).toBe('destination_blocked');
    expect(step?.error?.message).toContain('slack.com');
    expect(run?.status).toBe('failed');
    expect(client.sent).toEqual([]);
  });

  it("REQ-487: Slack's refusal fails the run with Slack's reason", async () => {
    const v = await put('slack_bot2', { type: 'bearer', secrets: { token: 'xoxb-2' } });
    client.answer = { status: 200, body: { ok: false, error: 'not_in_channel' }, replayed: false };
    const runId = await trigger(post('slack_bot2'), { slack_bot2: v });
    const { step, run } = await runOnce(runId);
    expect(step?.error).toMatchObject({
      code: 'upstream_http',
      message: 'Slack refused the message: not_in_channel',
    });
    expect(run?.status).toBe('failed');
  });

  it('REQ-487: a worker with the extension catalog declares slack_message_step', () => {
    expect(
      declaredFeatures({
        secrets: true,
        connections: true,
        enforceLimits: false,
        extensionNodeTypes: runnableExtensionTypes(catalogs.extension?.nodeTypes ?? [], {
          operations: false,
        }),
      }),
    ).toContain('slack_message_step');
  });
});
