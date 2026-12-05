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
  connectionSecretRef,
  httpRequestExecutor,
  loadCatalog,
  retryPolicy,
  validateDefinition,
  type Lease,
  type OutboundRequest,
  type SecretCipher,
  type SideEffectClient,
  type WorkflowDefinition,
} from '@relay/engine';
import { newRunId } from '../../../../test/harness/builders.js';
import { createTestDatabase, type TestDatabase } from '../../../../test/harness/test-db.js';
import type { RunHandlerContext } from '../../src/services/run-handler.js';
import { createConnectionResolver } from '../../src/services/connection-resolver.js';
import { createLeaseService, type LeaseService } from '../../src/services/lease-service.js';
import { createStepService } from '../../src/services/step-service.js';

const catalog = loadCatalog(
  JSON.parse(
    readFileSync(new URL('../../../../pack/data/node_catalog.json', import.meta.url), 'utf8'),
  ),
);
const log = pino({ level: 'silent' });
const KEK = Buffer.alloc(32, 4);
const WS = 'ws_default';
const ORIGIN = 'https://api.example.test:443';

let db: TestDatabase;
let pool: { end(): Promise<void> };
let uow: UnitOfWork<Repositories>;
let leases: LeaseService;
let kysely: ReturnType<typeof createDb>;
let seq = 0;
const sent: OutboundRequest[] = [];

const client: SideEffectClient = {
  send(req) {
    sent.push(req);
    return Promise.resolve({ status: 200, body: { ok: true }, replayed: false });
  },
};

function service(cipher: SecretCipher) {
  return createStepService({
    uow,
    catalog,
    stepCeiling: 1_000,
    retry: retryPolicy({ httpMaxRetries: 2, retryBaseMs: 2_000, retryCapMs: 30_000 }),
    random: () => 0.5,
    executors: { http_request: httpRequestExecutor({ client }) },
    connections: createConnectionResolver({
      uow: createUnitOfWork(kysely, (ex) => ({
        secretReads: createSecretReader(ex),
        connectionReads: createConnectionReader(ex),
      })),
      cipher,
    }),
  });
}

const ctx = (): RunHandlerContext => ({
  signal: new AbortController().signal,
  log,
  exclusive: (fn) => fn(),
});

interface Put {
  readonly type: ConnectionType;
  readonly config?: Record<string, string>;
  readonly secrets?: Record<string, string>;
  readonly origins?: readonly string[];
}

/** Adds the next version of `name`, sealing as the api's put does (D-1270). */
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
    const latest = current === null ? [] : await connections.versions(name);
    const added = await connections.addVersion({
      name,
      version,
      type: p.type,
      config: p.config ?? {},
      allowedOrigins: p.origins ?? [ORIGIN],
      secrets:
        p.secrets === undefined
          ? { kind: 'borrow', from: latest[0]?.secretsFrom ?? 1 }
          : {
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

function callWith(
  headers: Record<string, unknown>,
  url = 'https://api.example.test/charge',
): WorkflowDefinition {
  seq += 1;
  const def: WorkflowDefinition = {
    id: `wf_conn_${String(seq)}`,
    name: 'Connection call',
    trigger: { type: 'manual' },
    entry: 'call',
    limits: { max_steps: 5 },
    nodes: [
      {
        id: 'call',
        type: 'http_request',
        params: { method: 'POST', url, headers, body: { n: 1 } },
        next: null,
      },
    ],
  };
  const checked = validateDefinition(def, catalog, { secrets: true, connections: true });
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
      traceId: 'b'.repeat(32),
      traceParent: null,
      connectionPins: pins,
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

async function stepOf(runId: string) {
  const res = await db.pool.query<{
    status: string;
    resolved_input: { headers: Record<string, unknown> };
    error: { code: string; message: string } | null;
  }>('SELECT status, resolved_input, error FROM steps WHERE run_id = $1', [runId]);
  const run = await db.pool.query<{ status: string; error: { code: string } | null }>(
    'SELECT status, error FROM runs WHERE id = $1',
    [runId],
  );
  return { step: res.rows[0], run: run.rows[0] };
}

async function runOnce(runId: string, cipher = createLocalSecretCipher(KEK)) {
  await service(cipher).runHandler(await claim(runId), ctx());
  return stepOf(runId);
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
      features: ['secret_refs', 'connection_refs'],
    },
    { log },
  );
});
beforeEach(async () => {
  sent.length = 0;
  await db.pool.query(
    `UPDATE jobs SET state = 'done', lease_owner = NULL, lease_expires_at = NULL`,
  );
});
afterAll(async () => {
  await pool.end();
  await db.drop();
});

describe('connection resolution at step time', () => {
  it('REQ-460: the step sends the pinned version as a bearer header, and stored copies keep the reference', async () => {
    const v1 = await put('billing', { type: 'bearer', secrets: { token: 'tok-first' } });
    const runId = await trigger(callWith({ Authorization: { $connection: 'billing' } }), {
      billing: v1,
    });
    // A rotation after the trigger doesn't change what the run sends.
    await put('billing', { type: 'bearer', secrets: { token: 'tok-second' } });
    const { step, run } = await runOnce(runId);
    expect(sent.map((r) => r.headers['Authorization'])).toEqual(['Bearer tok-first']);
    expect(run?.status).toBe('succeeded');
    expect(step?.resolved_input.headers['Authorization']).not.toContain('tok-first');
    const rows = await db.pool.query<{ t: string }>(
      `SELECT concat(s::text, r::text) AS t FROM steps s JOIN runs r ON r.id = s.run_id WHERE r.id = $1`,
      [runId],
    );
    expect(rows.rows[0]?.t).not.toContain('tok-first');
  });

  it('REQ-460: a settings-only version opens the credentials it borrows', async () => {
    await put('borrowed', {
      type: 'api_key',
      config: { header: 'X-Api-Key' },
      secrets: { key: 'k1' },
    });
    const v2 = await put('borrowed', {
      type: 'api_key',
      config: { header: 'X-Api-Key' },
      origins: [ORIGIN, 'https://other.example.test:443'],
    });
    const runId = await trigger(callWith({ 'X-Api-Key': { $connection: 'borrowed' } }), {
      borrowed: v2,
    });
    expect((await runOnce(runId)).run?.status).toBe('succeeded');
    expect(sent.map((r) => r.headers['X-Api-Key'])).toEqual(['k1']);
  });

  it('REQ-460: basic credentials render as Basic base64(user:password)', async () => {
    const v = await put('basic_conn', {
      type: 'basic',
      config: { username: 'svc' },
      secrets: { password: 'pw' },
    });
    const runId = await trigger(callWith({ Authorization: { $connection: 'basic_conn' } }), {
      basic_conn: v,
    });
    await runOnce(runId);
    expect(sent.map((r) => r.headers['Authorization'])).toEqual([
      `Basic ${Buffer.from('svc:pw').toString('base64')}`,
    ]);
  });

  it('REQ-460: a connection disabled after the trigger fails the step as connection_disabled and sends nothing', async () => {
    const v = await put('switched_off', { type: 'bearer', secrets: { token: 't' } });
    const runId = await trigger(callWith({ Authorization: { $connection: 'switched_off' } }), {
      switched_off: v,
    });
    await db.pool.query(`UPDATE connections SET status = 'disabled' WHERE name = 'switched_off'`);
    const { run } = await runOnce(runId);
    expect(sent).toEqual([]);
    expect(run).toMatchObject({ status: 'failed', error: { code: 'connection_disabled' } });
  });

  it('REQ-460: a host the pinned version does not allow fails as destination_blocked before anything opens', async () => {
    const v = await put('narrow', {
      type: 'bearer',
      secrets: { token: 't' },
      origins: ['https://only.example.test:443'],
    });
    const runId = await trigger(callWith({ Authorization: { $connection: 'narrow' } }), {
      narrow: v,
    });
    // A wrong KEK would fail as secret_unavailable if the origin check came after opening.
    const { run } = await runOnce(runId, createLocalSecretCipher(Buffer.alloc(32, 9)));
    expect(sent).toEqual([]);
    expect(run).toMatchObject({ status: 'failed', error: { code: 'destination_blocked' } });
  });

  it('REQ-460: a credential in a header its type does not fill fails as connection_unusable', async () => {
    const bearer = await put('misplaced', { type: 'bearer', secrets: { token: 't' } });
    const runId = await trigger(callWith({ 'X-Token': { $connection: 'misplaced' } }), {
      misplaced: bearer,
    });
    expect((await runOnce(runId)).run).toMatchObject({
      status: 'failed',
      error: { code: 'connection_unusable' },
    });
    const hmac = await put('signer', {
      type: 'hmac',
      config: { header: 'X-Signature', algorithm: 'sha256', encoding: 'hex' },
      secrets: { secret: 's' },
    });
    const signed = await trigger(callWith({ 'X-Signature': { $connection: 'signer' } }), {
      signer: hmac,
    });
    expect((await runOnce(signed)).run).toMatchObject({
      status: 'failed',
      error: { code: 'connection_unusable' },
    });
    expect(sent).toEqual([]);
  });

  it('REQ-460: a reference with no pin fails as connection_unusable', async () => {
    await put('unpinned', { type: 'bearer', secrets: { token: 't' } });
    const runId = await trigger(callWith({ Authorization: { $connection: 'unpinned' } }), {});
    expect((await runOnce(runId)).run).toMatchObject({
      status: 'failed',
      error: { code: 'connection_unusable' },
    });
    expect(sent).toEqual([]);
  });

  it('REQ-460: a pinned version that is no longer stored fails as connection_unusable', async () => {
    await put('gone_version', { type: 'bearer', secrets: { token: 't' } });
    const runId = await trigger(callWith({ Authorization: { $connection: 'gone_version' } }), {
      gone_version: 99,
    });
    expect((await runOnce(runId)).run).toMatchObject({
      status: 'failed',
      error: { code: 'connection_unusable' },
    });
    expect(sent).toEqual([]);
  });

  it('REQ-460: credentials that do not authenticate are a permanent secret_unavailable', async () => {
    await put('donor', { type: 'bearer', secrets: { token: 'donor-token' } });
    const v = await put('moved_bytes', { type: 'bearer', secrets: { token: 'own-token' } });
    // Another connection's bytes: the key opens, the additional data doesn't match.
    await db.pool.query(
      `UPDATE connection_versions SET ciphertext =
         (SELECT ciphertext FROM connection_versions WHERE name = 'donor' AND version = 1)
        WHERE name = 'moved_bytes' AND version = $1`,
      [v],
    );
    const runId = await trigger(callWith({ Authorization: { $connection: 'moved_bytes' } }), {
      moved_bytes: v,
    });
    expect((await runOnce(runId)).run).toMatchObject({
      status: 'failed',
      error: { code: 'secret_unavailable' },
    });
    expect(sent).toEqual([]);
  });

  it('REQ-460: a KEK the worker lacks is a retryable secret_unavailable', async () => {
    const v = await put('keyed', { type: 'bearer', secrets: { token: 'later' } });
    const runId = await trigger(callWith({ Authorization: { $connection: 'keyed' } }), {
      keyed: v,
    });
    const { step, run } = await runOnce(runId, createLocalSecretCipher(Buffer.alloc(32, 9)));
    expect(sent).toEqual([]);
    expect(step).toMatchObject({ status: 'retry_wait', error: { code: 'secret_unavailable' } });
    expect(run?.status).toBe('running');
    await db.pool.query('UPDATE jobs SET run_at = now() WHERE run_id = $1', [runId]);
    await runOnce(runId);
    expect(sent.map((r) => r.headers['Authorization'])).toEqual(['Bearer later']);
  });

  it('REQ-460: a worker without connection_refs never claims a run that pinned one', async () => {
    const v = await put('not_here', { type: 'bearer', secrets: { token: 't' } });
    const runId = await trigger(callWith({ Authorization: { $connection: 'not_here' } }), {
      not_here: v,
    });
    const without = createLeaseService(
      uow,
      {
        owner: 'w-no-conn',
        leaseMs: 30_000,
        heartbeatMs: 5_000,
        maxReclaims: 10,
        features: ['secret_refs'],
      },
      { log },
    );
    expect(await without.claim()).toBeNull();
    expect((await claim(runId)).runId).toBe(runId);
  });

  it('REQ-460: behind the claim guard, a step service without the resolver retries instead of sending the reference', async () => {
    const v = await put('off_here', { type: 'bearer', secrets: { token: 't' } });
    const runId = await trigger(callWith({ Authorization: { $connection: 'off_here' } }), {
      off_here: v,
    });
    const off = createStepService({
      uow,
      catalog,
      stepCeiling: 1_000,
      retry: retryPolicy({ httpMaxRetries: 2, retryBaseMs: 2_000, retryCapMs: 30_000 }),
      random: () => 0.5,
      executors: { http_request: httpRequestExecutor({ client }) },
    });
    await off.runHandler(await claim(runId), ctx());
    expect(sent).toEqual([]);
    expect((await stepOf(runId)).step).toMatchObject({
      status: 'retry_wait',
      error: { code: 'secret_unavailable' },
    });
  });
});
