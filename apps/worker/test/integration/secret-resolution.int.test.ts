import { readFileSync } from 'node:fs';
import { pino } from 'pino';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createLocalSecretCipher, ResendTransport } from '@relay/clients';
import {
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
  httpRequestExecutor,
  loadCatalog,
  loadCatalogs,
  sendEmailExecutor,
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
import { createLeaseService, type LeaseService } from '../../src/services/lease-service.js';
import { createSecretResolver } from '../../src/services/secret-resolver.js';
import { createStepService } from '../../src/services/step-service.js';

const catalog = loadCatalog(
  JSON.parse(
    readFileSync(new URL('../../../../pack/data/node_catalog.json', import.meta.url), 'utf8'),
  ),
);
const log = pino({ level: 'silent' });
const KEK = Buffer.alloc(32, 3);
const WS = 'ws_default';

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
    secrets: createSecretResolver({
      uow: createUnitOfWork(kysely, (ex) => ({ secretReads: createSecretReader(ex) })),
      cipher,
    }),
  });
}

const ctx = (): RunHandlerContext => ({
  signal: new AbortController().signal,
  log,
  exclusive: (fn) => fn(),
});

/** Stores `value` as the next version of `name`, as the api's put does. */
async function put(name: string, value: string): Promise<number> {
  const cipher = createLocalSecretCipher(KEK);
  const secrets = createUnitOfWork(kysely, (ex) => ({
    secrets: createSecretRepository(ex, { workspaceId: WS }),
  }));
  const res = await secrets.transaction(async ({ secrets: repo }) => {
    const stored = await repo.lockKey();
    let dataKey: Buffer;
    if (stored === null) {
      const made = await cipher.newKey(WS);
      await repo.createKey(made.wrapped);
      dataKey = made.dataKey;
    } else {
      dataKey = await cipher.unwrap(WS, stored);
    }
    const version = await repo.nextVersion(name);
    await repo.addVersion(
      name,
      version,
      cipher.seal(dataKey, { workspaceId: WS, name, version }, value),
    );
    return { ok: true, version };
  });
  return res.version;
}

function callWith(
  headers: Record<string, unknown>,
  body: Record<string, unknown> = { n: 1 },
): WorkflowDefinition {
  seq += 1;
  const def: WorkflowDefinition = {
    id: `wf_secret_${String(seq)}`,
    name: 'Secret call',
    trigger: { type: 'manual' },
    entry: 'call',
    limits: { max_steps: 5 },
    nodes: [
      {
        id: 'call',
        type: 'http_request',
        params: {
          method: 'POST',
          url: 'https://api.example.test/charge',
          headers,
          body,
        },
        next: null,
      },
    ],
  };
  const checked = validateDefinition(def, catalog, { secrets: true });
  if (!checked.ok) throw new Error(JSON.stringify(checked.errors));
  return def;
}

async function trigger(
  def: WorkflowDefinition,
  pins: Record<string, number>,
  binding?: { tenant: string; aliases: Record<string, string> },
): Promise<string> {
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
      secretPins: pins,
      ...(binding === undefined ? {} : { secretBinding: binding }),
    });
    if (created.kind !== 'created') throw new Error(created.kind);
    await r.jobs.enqueue(runId);
    return { ok: true };
  });
  return runId;
}

async function claim(runId: string, by: LeaseService = leases): Promise<Lease> {
  const lease = await by.claim();
  if (lease?.runId !== runId) throw new Error('claimed the wrong run');
  return lease;
}

async function stepOf(runId: string) {
  const res = await db.pool.query<{
    status: string;
    resolved_input: { headers: Record<string, unknown>; body: Record<string, unknown> };
    error: { code: string; message: string } | null;
  }>('SELECT status, resolved_input, error FROM steps WHERE run_id = $1', [runId]);
  const run = await db.pool.query<{ status: string; error: { code: string } | null }>(
    'SELECT status, error FROM runs WHERE id = $1',
    [runId],
  );
  return { step: res.rows[0], run: run.rows[0] };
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
      features: ['secret_refs'],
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

describe('secret resolution at step time', () => {
  it('REQ-384: a tenant’s run sends its bound secret at the pinned version, and only a worker declaring secret_bindings claims it', async () => {
    await put('STRIPE_KEY', 'sk_shared');
    const acme = await put('STRIPE_KEY_ACME', 'sk_acme_one');
    const runId = await trigger(
      callWith({ Authorization: { $secret: 'STRIPE_KEY' } }),
      { STRIPE_KEY: acme },
      { tenant: 'acme', aliases: { STRIPE_KEY: 'STRIPE_KEY_ACME' } },
    );
    // A worker from before REQ-384 would send the shared secret, so it never claims the run.
    expect(await leases.claim()).toBeNull();
    const bindingAware = createLeaseService(
      uow,
      {
        owner: 'w-bindings',
        leaseMs: 30_000,
        heartbeatMs: 5_000,
        maxReclaims: 10,
        features: ['secret_refs', 'secret_bindings'],
      },
      { log },
    );
    await put('STRIPE_KEY_ACME', 'sk_acme_two');
    await service(createLocalSecretCipher(KEK)).runHandler(await claim(runId, bindingAware), ctx());
    expect(sent.map((r) => r.headers['Authorization'])).toEqual(['sk_acme_one']);
    const { step, run } = await stepOf(runId);
    expect(run?.status).toBe('succeeded');
    expect(step?.resolved_input.headers['Authorization']).toBe('[Redacted]');
  });

  it('REQ-384: a revoked bound version fails the tenant’s step as secret_revoked, naming the bound secret', async () => {
    const version = await put('GONE_TENANT_KEY', 'gone');
    const runId = await trigger(
      callWith({ Authorization: { $secret: 'SHARED_GONE' } }),
      { SHARED_GONE: version },
      { tenant: 'acme', aliases: { SHARED_GONE: 'GONE_TENANT_KEY' } },
    );
    await db.pool.query(
      `UPDATE secrets SET status = 'revoked', revoked_at = now() WHERE name = 'GONE_TENANT_KEY'`,
    );
    const bindingAware = createLeaseService(
      uow,
      {
        owner: 'w-bindings-2',
        leaseMs: 30_000,
        heartbeatMs: 5_000,
        maxReclaims: 10,
        features: ['secret_refs', 'secret_bindings'],
      },
      { log },
    );
    await service(createLocalSecretCipher(KEK)).runHandler(await claim(runId, bindingAware), ctx());
    expect(sent).toEqual([]);
    const { step } = await stepOf(runId);
    expect(step?.error).toMatchObject({ code: 'secret_revoked' });
    expect(step?.error?.message).toContain('GONE_TENANT_KEY');
  });

  it('REQ-223: the step sends the pinned version, and every stored copy keeps the reference', async () => {
    const v1 = await put('API_TOKEN', 'Bearer first');
    const body = await put('BODY_TOKEN', 'body-secret');
    const runId = await trigger(
      callWith(
        { Authorization: { $secret: 'API_TOKEN' } },
        { n: 1, token: { $secret: 'BODY_TOKEN' } },
      ),
      { API_TOKEN: v1, BODY_TOKEN: body },
    );
    // A put after the trigger doesn't change what the run sends.
    await put('API_TOKEN', 'Bearer second');
    await service(createLocalSecretCipher(KEK)).runHandler(await claim(runId), ctx());
    expect(sent.map((r) => [r.headers['Authorization'], r.body])).toEqual([
      ['Bearer first', { n: 1, token: 'body-secret' }],
    ]);
    const { step, run } = await stepOf(runId);
    expect(run?.status).toBe('succeeded');
    // A credential header is redacted as ever; the body keeps the reference, never the value.
    expect(step?.resolved_input.headers['Authorization']).toBe('[Redacted]');
    expect(step?.resolved_input.body).toEqual({ n: 1, token: { $secret: 'BODY_TOKEN' } });
    const rows = await db.pool.query<{ t: string }>(
      `SELECT concat(s::text, r::text) AS t FROM steps s JOIN runs r ON r.id = s.run_id WHERE r.id = $1`,
      [runId],
    );
    expect(rows.rows[0]?.t).not.toContain('Bearer first');
    expect(rows.rows[0]?.t).not.toContain('body-secret');
  });

  it('REQ-223: a revoked pinned version fails the step as secret_revoked, permanently, and nothing is sent', async () => {
    const version = await put('REVOKED_TOKEN', 'gone');
    const runId = await trigger(callWith({ Authorization: { $secret: 'REVOKED_TOKEN' } }), {
      REVOKED_TOKEN: version,
    });
    await db.pool.query(
      `UPDATE secrets SET status = 'revoked', revoked_at = now() WHERE name = 'REVOKED_TOKEN'`,
    );
    await service(createLocalSecretCipher(KEK)).runHandler(await claim(runId), ctx());
    expect(sent).toEqual([]);
    const { step, run } = await stepOf(runId);
    expect(run).toMatchObject({ status: 'failed', error: { code: 'secret_revoked' } });
    expect(step?.error?.code).toBe('secret_revoked');
  });

  it('REQ-223: a reference with no pin fails as secret_revoked', async () => {
    await put('UNPINNED', 'v');
    const runId = await trigger(callWith({ Authorization: { $secret: 'UNPINNED' } }), {});
    await service(createLocalSecretCipher(KEK)).runHandler(await claim(runId), ctx());
    expect(sent).toEqual([]);
    expect((await stepOf(runId)).run).toMatchObject({
      status: 'failed',
      error: { code: 'secret_revoked' },
    });
  });

  it('REQ-223: a KEK the worker lacks is a retryable secret_unavailable, never snapshot_mismatch', async () => {
    const version = await put('KEYED', 'v');
    const runId = await trigger(callWith({ Authorization: { $secret: 'KEYED' } }), {
      KEYED: version,
    });
    const wrongKek = createLocalSecretCipher(Buffer.alloc(32, 9));
    await service(wrongKek).runHandler(await claim(runId), ctx());
    expect(sent).toEqual([]);
    const { step, run } = await stepOf(runId);
    expect(step).toMatchObject({ status: 'retry_wait', error: { code: 'secret_unavailable' } });
    expect(run?.status).toBe('running');
    // With the KEK back, the next attempt sends.
    await db.pool.query('UPDATE jobs SET run_at = now() WHERE run_id = $1', [runId]);
    await service(createLocalSecretCipher(KEK)).runHandler(await claim(runId), ctx());
    expect(sent.map((r) => r.headers['Authorization'])).toEqual(['v']);
    expect((await stepOf(runId)).run?.status).toBe('succeeded');
  });

  it('REQ-581: a pre-send secret retry preserves unknown evidence through the terminal failure', async () => {
    const version = await put('RETRY_THEN_REVOKE', 'v');
    const runId = await trigger(callWith({ Authorization: { $secret: 'RETRY_THEN_REVOKE' } }), {
      RETRY_THEN_REVOKE: version,
    });
    // The first attempt entered retry_wait without proof of the upstream outcome.
    await db.pool.query(
      `INSERT INTO steps (run_id, step_seq, node_id, node_type, status, idempotency_key)
       VALUES ($1, 1, 'call', 'http_request', 'dispatching', $1 || ':1')`,
      [runId],
    );
    await db.pool.query(
      `UPDATE steps SET status = 'retry_wait', next_attempt_at = now() WHERE run_id = $1`,
      [runId],
    );
    await db.pool.query('UPDATE runs SET steps_executed = 1 WHERE id = $1', [runId]);
    const wrongKek = createLocalSecretCipher(Buffer.alloc(32, 9));
    await service(wrongKek).runHandler(await claim(runId), ctx());
    const evidence = () =>
      db.pool.query('SELECT status, attempt, dispatch_state FROM steps WHERE run_id = $1', [runId]);
    expect((await evidence()).rows).toEqual([
      { status: 'retry_wait', attempt: 2, dispatch_state: 'unknown' },
    ]);
    await db.pool.query(
      `UPDATE secrets SET status = 'revoked', revoked_at = now() WHERE name = 'RETRY_THEN_REVOKE'`,
    );
    await db.pool.query('UPDATE jobs SET run_at = now() WHERE run_id = $1', [runId]);
    await service(createLocalSecretCipher(KEK)).runHandler(await claim(runId), ctx());
    expect((await evidence()).rows).toEqual([
      { status: 'failed', attempt: 3, dispatch_state: 'unknown' },
    ]);
    expect(sent).toEqual([]);
  });

  it('REQ-223b: a worker with the store off declares no features and never claims a pinned run', async () => {
    const version = await put('NOT_HERE', 'v');
    const runId = await trigger(callWith({ Authorization: { $secret: 'NOT_HERE' } }), {
      NOT_HERE: version,
    });
    const stepOne = createLeaseService(
      uow,
      { owner: 'w-off', leaseMs: 30_000, heartbeatMs: 5_000, maxReclaims: 10 },
      { log },
    );
    expect(await stepOne.claim()).toBeNull();
    // The run waits, ready, for a worker that declares secret_refs.
    const job = await db.pool.query<{ state: string }>('SELECT state FROM jobs WHERE run_id = $1', [
      runId,
    ]);
    expect(job.rows[0]?.state).toBe('ready');
    expect((await claim(runId)).runId).toBe(runId);
  });

  it('REQ-223: behind the claim guard, a step service without the resolver still retries a pinned step instead of sending the reference', async () => {
    const version = await put('OFF_HERE', 'v');
    const runId = await trigger(callWith({ Authorization: { $secret: 'OFF_HERE' } }), {
      OFF_HERE: version,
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

  it('REQ-223: a ciphertext moved to another version is a permanent secret_unavailable', async () => {
    await put('MOVED', 'one');
    const v2 = await put('MOVED', 'two');
    // Copy version 1's bytes over version 2: the key opens, the additional data doesn't match.
    await db.pool.query(
      `UPDATE secrets SET ciphertext = (SELECT ciphertext FROM secrets WHERE name = 'MOVED' AND version = 1)
        WHERE name = 'MOVED' AND version = 2`,
    );
    const runId = await trigger(callWith({ Authorization: { $secret: 'MOVED' } }), { MOVED: v2 });
    await service(createLocalSecretCipher(KEK)).runHandler(await claim(runId), ctx());
    expect(sent).toEqual([]);
    expect((await stepOf(runId)).run).toMatchObject({
      status: 'failed',
      error: { code: 'secret_unavailable' },
    });
  });

  it('REQ-626: send_email opens its credential secret for the transport only, and the step keeps the reference', async () => {
    const version = await put('RESEND_KEY', 're_live_secret');
    seq += 1;
    const def: WorkflowDefinition = {
      id: `wf_mail_${String(seq)}`,
      name: 'Mail',
      trigger: { type: 'manual' },
      entry: 'mail',
      limits: { max_steps: 5 },
      nodes: [
        {
          id: 'mail',
          type: 'send_email',
          params: {
            to: 'ana@example.com',
            subject: 'Hello',
            text: 'Thanks.',
            credential: { $secret: 'RESEND_KEY' },
          },
          next: null,
        },
      ],
    };
    const { pack, extension } = loadCatalogs(
      JSON.parse(
        readFileSync(new URL('../../../../pack/data/node_catalog.json', import.meta.url), 'utf8'),
      ),
      { extension: true },
    );
    const checked = validateDefinition(def, pack, { secrets: true, extension });
    if (!checked.ok) throw new Error(JSON.stringify(checked.errors));
    const runId = await trigger(def, { RESEND_KEY: version });
    const mailer: SideEffectClient = {
      send(req) {
        sent.push(req);
        return Promise.resolve({ status: 200, body: { id: 'em_9' }, replayed: false });
      },
    };
    const steps = createStepService({
      uow,
      catalog: pack,
      extension,
      stepCeiling: 1_000,
      retry: retryPolicy({ httpMaxRetries: 2, retryBaseMs: 2_000, retryCapMs: 30_000 }),
      random: () => 0.5,
      executors: {
        send_email: sendEmailExecutor({
          transport: new ResendTransport({ client: mailer, baseUrl: 'https://resend.test' }),
          from: 'Support <support@shop.test>',
        }),
      },
      secrets: createSecretResolver({
        uow: createUnitOfWork(kysely, (ex) => ({ secretReads: createSecretReader(ex) })),
        cipher: createLocalSecretCipher(KEK),
      }),
    });
    const mailLeases = createLeaseService(
      uow,
      {
        owner: 'w-mail',
        leaseMs: 30_000,
        heartbeatMs: 5_000,
        maxReclaims: 10,
        features: ['secret_refs', 'send_email_step'],
      },
      { log },
    );
    const lease = await mailLeases.claim();
    if (lease?.runId !== runId) throw new Error('claimed the wrong run');
    await steps.runHandler(lease, ctx());
    expect(sent).toEqual([
      {
        method: 'POST',
        url: 'https://resend.test/emails',
        headers: { authorization: 'Bearer re_live_secret' },
        body: {
          from: 'Support <support@shop.test>',
          to: ['ana@example.com'],
          subject: 'Hello',
          text: 'Thanks.',
        },
        idempotencyKey: `${runId}:1`,
      },
    ]);
    const { run } = await stepOf(runId);
    expect(run?.status).toBe('succeeded');
    const stored = await db.pool.query<{ resolved_input: unknown; output: unknown }>(
      'SELECT resolved_input, output FROM steps WHERE run_id = $1',
      [runId],
    );
    expect(stored.rows[0]).toMatchObject({
      resolved_input: { credential: { $secret: 'RESEND_KEY' } },
      output: { delivered: true, message_id: 'em_9', transport: 'resend' },
    });
    expect(JSON.stringify(stored.rows)).not.toContain('re_live_secret');
  });
});
