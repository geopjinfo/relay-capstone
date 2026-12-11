import { createHmac } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { pino } from 'pino';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createLocalSecretCipher, HttpSideEffectClient } from '@relay/clients';
import {
  createConnectionGrantRepository,
  createConnectionReader,
  createConnectionRepository,
  createConnectionTokenRepository,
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
  connectionGrantRef,
  connectionTokenRef,
  connectionSecretRef,
  httpRequestExecutor,
  loadCatalog,
  UpstreamError,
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
import {
  createOAuth2Tokens,
  type FetchToken,
  type RefreshToken,
} from '../../src/services/oauth2-tokens.js';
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

function service(cipher: SecretCipher, via: SideEffectClient = client) {
  return createStepService({
    uow,
    catalog,
    stepCeiling: 1_000,
    retry: retryPolicy({ httpMaxRetries: 2, retryBaseMs: 2_000, retryCapMs: 30_000 }),
    random: () => 0.5,
    executors: { http_request: httpRequestExecutor({ client: via }) },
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
  check = true,
  body: unknown = { n: 1 },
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
        params: { method: 'POST', url, headers, body },
        next: null,
      },
    ],
  };
  if (!check) return def;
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
    attempts: unknown[] | null;
  }>('SELECT status, resolved_input, error, attempts FROM steps WHERE run_id = $1', [runId]);
  const run = await db.pool.query<{ status: string; error: { code: string } | null }>(
    'SELECT status, error FROM runs WHERE id = $1',
    [runId],
  );
  return { step: res.rows[0], run: run.rows[0] };
}

async function runOnce(
  runId: string,
  cipher = createLocalSecretCipher(KEK),
  via: SideEffectClient = client,
  handler: RunHandlerContext = ctx(),
) {
  await service(cipher, via).runHandler(await claim(runId), handler);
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
      features: [
        'secret_refs',
        'connection_refs',
        'http_request_params',
        'oauth2_connections',
        'oauth2_consent',
      ],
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
    // An hmac connection signs in the header it names, and nowhere else (REQ-465).
    const signed = await trigger(callWith({ 'X-Token': { $connection: 'signer' } }), {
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

/** A local server that records every request it gets, answering as `reply` says. */
async function listen(
  reply: (
    req: IncomingMessage,
    body: string,
  ) => { status: number; headers?: Record<string, string> },
): Promise<{
  origin: string;
  got: { url: string; headers: IncomingMessage['headers']; body: string }[];
  server: Server;
}> {
  const got: { url: string; headers: IncomingMessage['headers']; body: string }[] = [];
  const server = createServer((req, res) => {
    let body = '';
    req.setEncoding('utf8');
    req.on('data', (chunk: string) => {
      body += chunk;
    });
    req.on('end', () => {
      got.push({ url: req.url ?? '', headers: req.headers, body });
      const r = reply(req, body);
      res.writeHead(r.status, { 'content-type': 'application/json', ...r.headers });
      res.end('{}');
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address: AddressInfo | string | null = server.address();
  if (address === null || typeof address === 'string') throw new Error('no port');
  const { port } = address;
  return { origin: `http://127.0.0.1:${String(port)}`, got, server };
}

const close = (server: Server) =>
  new Promise<void>((resolve) => {
    server.close(() => {
      resolve();
    });
  });

const http = new HttpSideEffectClient({ timeoutMs: 5_000, maxResponseBytes: 65_536 });

describe('authenticated http_request (REQ-465)', () => {
  it('REQ-465: an hmac connection signs the exact bytes the receiver gets, and nothing stored or logged holds the key or the signature', async () => {
    const receiver = await listen(() => ({ status: 200 }));
    const lines: string[] = [];
    const captured = pino({ level: 'trace' }, { write: (line: string) => lines.push(line) });
    try {
      const v = await put('webhook_signer', {
        type: 'hmac',
        config: { header: 'X-Signature', algorithm: 'sha256', encoding: 'hex' },
        secrets: { secret: 'whsec-test-key' },
        origins: [receiver.origin],
      });
      const runId = await trigger(
        callWith(
          { 'X-Signature': { $connection: 'webhook_signer' } },
          `${receiver.origin}/hook`,
          true,
          // Non-ASCII proves the client sends the signed UTF-8 bytes as they are.
          { name: 'Zoë', b: 1, a: [true, null] },
        ),
        { webhook_signer: v },
      );
      const { run } = await runOnce(runId, createLocalSecretCipher(KEK), http, {
        ...ctx(),
        log: captured,
      });
      expect(run?.status).toBe('succeeded');
      const [got] = receiver.got;
      // The snapshot comes back from jsonb, so key order is Postgres's; the bytes are what count.
      const raw = got?.body ?? '';
      expect(JSON.parse(raw)).toEqual({ name: 'Zoë', b: 1, a: [true, null] });
      const signature = createHmac('sha256', 'whsec-test-key').update(raw, 'utf8').digest('hex');
      expect(got?.headers['x-signature']).toBe(signature);
      const rows = await db.pool.query<{ t: string }>(
        `SELECT concat(s::text, r::text) AS t FROM steps s JOIN runs r ON r.id = s.run_id WHERE r.id = $1`,
        [runId],
      );
      expect(rows.rows[0]?.t).not.toContain('whsec-test-key');
      expect(rows.rows[0]?.t).not.toContain(signature);
      const logged = lines.join('');
      expect(logged).not.toContain('whsec-test-key');
      expect(logged).not.toContain(signature);
    } finally {
      await close(receiver.server);
    }
  });

  it('REQ-465: sha512 in base64 signs too, and a step can sign with one hmac connection only', async () => {
    const one = await put('sig512', {
      type: 'hmac',
      config: { header: 'X-Sig', algorithm: 'sha512', encoding: 'base64' },
      secrets: { secret: 'k512' },
    });
    const runId = await trigger(callWith({ 'X-Sig': { $connection: 'sig512' } }), { sig512: one });
    expect((await runOnce(runId)).run?.status).toBe('succeeded');
    expect(sent[0]?.rawBody).toBe('{"n":1}');
    expect(sent[0]?.headers['X-Sig']).toBe(
      createHmac('sha512', 'k512').update('{"n":1}').digest('base64'),
    );
    sent.length = 0;
    const two = await put('sig_other', {
      type: 'hmac',
      config: { header: 'X-Sig-2', algorithm: 'sha256', encoding: 'hex' },
      secrets: { secret: 'k2' },
    });
    const both = await trigger(
      callWith({ 'X-Sig': { $connection: 'sig512' }, 'X-Sig-2': { $connection: 'sig_other' } }),
      { sig512: one, sig_other: two },
    );
    expect((await runOnce(both)).run).toMatchObject({
      status: 'failed',
      error: { code: 'connection_unusable' },
    });
    expect(sent).toEqual([]);
  });

  it('REQ-465: a stored hmac connection that names Content-Type, or two references in one header, fail as connection_unusable', async () => {
    const v = await put('ct_signer', {
      type: 'hmac',
      config: { header: 'Content-Type', algorithm: 'sha256', encoding: 'hex' },
      secrets: { secret: 's' },
    });
    const runId = await trigger(
      callWith(
        { 'Content-Type': { $connection: 'ct_signer' } },
        'https://api.example.test/charge',
        false,
      ),
      { ct_signer: v },
    );
    expect((await runOnce(runId)).run).toMatchObject({
      status: 'failed',
      error: { code: 'connection_unusable' },
    });
    const a = await put('first_ref', { type: 'bearer', secrets: { token: 'a' } });
    const b = await put('second_ref', { type: 'bearer', secrets: { token: 'b' } });
    const both = await trigger(
      callWith(
        {
          Authorization: { $connection: 'first_ref' },
          authorization: { $connection: 'second_ref' },
        },
        'https://api.example.test/charge',
        false,
      ),
      { first_ref: a, second_ref: b },
    );
    expect((await runOnce(both)).run).toMatchObject({
      status: 'failed',
      error: { code: 'connection_unusable' },
    });
    expect(sent).toEqual([]);
  });

  it('REQ-465: a lookalike header in a snapshot publish never saw cannot replace the credential', async () => {
    const v = await put('owned_header', { type: 'bearer', secrets: { token: 'real' } });
    const runId = await trigger(
      callWith(
        { authorization: 'Bearer chosen', Authorization: { $connection: 'owned_header' } },
        'https://api.example.test/charge',
        false,
      ),
      { owned_header: v },
    );
    expect((await runOnce(runId)).run?.status).toBe('succeeded');
    expect(sent[0]?.headers).toEqual({ Authorization: 'Bearer real' });
  });

  it("REQ-465: an editor pointing an admin's connection at a host they control is refused and the credential never leaves", async () => {
    const attacker = await listen(() => ({ status: 200 }));
    try {
      const v = await put('admin_crm', {
        type: 'bearer',
        secrets: { token: 'admin-secret-token' },
        origins: [ORIGIN],
      });
      // Publish accepts it: the origin is literal. The connection's allowed origins refuse it.
      const runId = await trigger(
        callWith({ Authorization: { $connection: 'admin_crm' } }, `${attacker.origin}/steal`),
        { admin_crm: v },
      );
      const { run } = await runOnce(runId, createLocalSecretCipher(KEK), http);
      expect(run).toMatchObject({ status: 'failed', error: { code: 'destination_blocked' } });
      expect(attacker.got).toEqual([]);
    } finally {
      await close(attacker.server);
    }
  });

  it('REQ-465: a template in the path cannot move the request to another host', async () => {
    const v = await put('path_tpl', { type: 'bearer', secrets: { token: 't' } });
    seq += 1;
    const def: WorkflowDefinition = {
      ...callWith({ Authorization: { $connection: 'path_tpl' } }),
      id: `wf_conn_tpl_${String(seq)}`,
    };
    const node = def.nodes[0];
    if (node === undefined) throw new Error('no node');
    const templated: WorkflowDefinition = {
      ...def,
      nodes: [
        {
          ...node,
          params: { ...node.params, url: 'https://api.example.test/{{trigger.body.path}}' },
        },
      ],
    };
    expect(validateDefinition(templated, catalog, { secrets: true, connections: true }).ok).toBe(
      true,
    );
    const runId = newRunId();
    await uow.transaction(async (r) => {
      await r.workflows.create(templated);
      await r.workflows.publish(templated.id, templated);
      const created = await r.runs.createQueued({
        runId,
        workflowId: templated.id,
        snapshot: templated,
        workflowVersion: 1,
        triggerType: 'manual',
        input: { path: '@evil.example.test/x' },
        traceId: 'c'.repeat(32),
        traceParent: null,
        connectionPins: { path_tpl: v },
      });
      if (created.kind !== 'created') throw new Error(created.kind);
      await r.jobs.enqueue(runId);
      return { ok: true };
    });
    await runOnce(runId);
    // Templates are URL-encoded into the path, so the @ and / can't start a new authority.
    expect(sent.map((r) => r.url)).toEqual(['https://api.example.test/%40evil.example.test%2Fx']);
  });

  it('REQ-465: a redirect to another origin is not followed, so the credential goes nowhere else', async () => {
    const elsewhere = await listen(() => ({ status: 200 }));
    const allowed = await listen(() => ({
      status: 302,
      headers: { location: `${elsewhere.origin}/landing` },
    }));
    try {
      const v = await put('redirected', {
        type: 'bearer',
        secrets: { token: 'stay-home' },
        origins: [allowed.origin],
      });
      const runId = await trigger(
        callWith({ Authorization: { $connection: 'redirected' } }, `${allowed.origin}/start`),
        { redirected: v },
      );
      const { run } = await runOnce(runId, createLocalSecretCipher(KEK), http);
      expect(allowed.got.map((g) => g.headers.authorization)).toEqual(['Bearer stay-home']);
      expect(elsewhere.got).toEqual([]);
      expect(run).toMatchObject({ status: 'failed', error: { code: 'upstream_http' } });
    } finally {
      await close(allowed.server);
      await close(elsewhere.server);
    }
  });

  it('REQ-465: query, response fields and a per-step timeout work end to end with a connection', async () => {
    const api = await listen(() => ({ status: 200 }));
    try {
      const v = await put('params_conn', {
        type: 'bearer',
        secrets: { token: 'tok' },
        origins: [api.origin],
      });
      seq += 1;
      const def: WorkflowDefinition = {
        id: `wf_params_${String(seq)}`,
        name: 'Params call',
        trigger: { type: 'manual' },
        entry: 'call',
        limits: { max_steps: 5 },
        nodes: [
          {
            id: 'call',
            type: 'http_request',
            params: {
              method: 'GET',
              url: `${api.origin}/search`,
              headers: { Authorization: { $connection: 'params_conn' } },
              query: { q: 'a b&c', page: 2 },
              response: { found: '', missing: '/nope' },
              timeout_ms: 2_000,
              max_response_bytes: 1_024,
            },
            next: null,
          },
        ],
      };
      const checked = validateDefinition(def, catalog, {
        secrets: true,
        connections: true,
        httpRequestParams: true,
      });
      expect(checked.ok).toBe(true);
      const runId = await trigger(def, { params_conn: v });
      const { run } = await runOnce(runId, createLocalSecretCipher(KEK), http);
      expect(run?.status).toBe('succeeded');
      expect(api.got.map((g) => g.url)).toEqual(['/search?q=a+b%26c&page=2']);
      expect(api.got[0]?.headers.authorization).toBe('Bearer tok');
      const out = await db.pool.query<{ output: unknown }>(
        'SELECT output FROM steps WHERE run_id = $1',
        [runId],
      );
      expect(out.rows[0]?.output).toEqual({
        status: 200,
        body: {},
        fields: { found: {}, missing: null },
      });
      const needs = await db.pool.query<{ required_features: string[] }>(
        'SELECT required_features FROM runs WHERE id = $1',
        [runId],
      );
      expect(needs.rows[0]?.required_features).toEqual(['connection_refs', 'http_request_params']);
      // A worker that would drop the params never claims such a run.
      const older = createLeaseService(
        uow,
        {
          owner: 'w-no-params',
          leaseMs: 30_000,
          heartbeatMs: 5_000,
          maxReclaims: 10,
          features: ['secret_refs', 'connection_refs'],
        },
        { log },
      );
      const again = await trigger({ ...def, id: `${def.id}_again` }, { params_conn: v });
      expect(await older.claim()).toBeNull();
      expect((await claim(again)).runId).toBe(again);
    } finally {
      await close(api.server);
    }
  });
});

const OAUTH_CONFIG = {
  token_url: 'https://auth.example.test/oauth/token',
  client_id: 'relay',
  client_auth: 'basic',
};

/** A step service whose resolver gets OAuth2 tokens through `fetchToken`, as worker `owner`. */
function oauthService(
  fetchToken: FetchToken,
  owner: string,
  refresh?: RefreshToken,
  via: SideEffectClient = client,
) {
  const cipher = createLocalSecretCipher(KEK);
  return createStepService({
    uow,
    catalog,
    stepCeiling: 1_000,
    retry: retryPolicy({ httpMaxRetries: 2, retryBaseMs: 2_000, retryCapMs: 30_000 }),
    random: () => 0.5,
    executors: { http_request: httpRequestExecutor({ client: via }) },
    connections: createConnectionResolver({
      uow: createUnitOfWork(kysely, (ex) => ({
        secretReads: createSecretReader(ex),
        connectionReads: createConnectionReader(ex),
      })),
      cipher,
      tokens: createOAuth2Tokens({
        uow: createUnitOfWork(kysely, (ex) => ({
          connectionTokens: createConnectionTokenRepository(ex),
        })),
        cipher,
        fetchToken,
        owner,
        log,
        pollMs: 20,
        ...(refresh === undefined
          ? {}
          : {
              grants: {
                uow: createUnitOfWork(kysely, (ex) => ({
                  connectionGrants: createConnectionGrantRepository(ex),
                })),
                refresh,
              },
            }),
      }),
    }),
  });
}

/** Counts token calls; each answers after `delayMs` with a numbered token. */
function tokenEndpoint(delayMs = 0, answer?: () => never) {
  const calls: { config: Readonly<Record<string, string>>; secret: string }[] = [];
  const fetchToken: FetchToken = async (config, secret) => {
    calls.push({ config, secret });
    await new Promise((r) => setTimeout(r, delayMs));
    if (answer !== undefined) answer();
    return { accessToken: `at-${String(calls.length)}`, expiresInSeconds: 3_600 };
  };
  return { calls, fetchToken };
}

async function oauthConnection(name: string, secret = 'client-secret-1'): Promise<number> {
  return put(name, {
    type: 'oauth2_client_credentials',
    config: OAUTH_CONFIG,
    secrets: { client_secret: secret },
  });
}

describe('oauth2 client-credentials connections (REQ-466)', () => {
  it('REQ-466: a step sends the access token as a bearer header, and the next run reuses the cached token', async () => {
    const v1 = await oauthConnection('crm_oauth');
    const endpoint = tokenEndpoint();
    const svc = oauthService(endpoint.fetchToken, 'w1');
    for (let i = 0; i < 2; i += 1) {
      const runId = await trigger(callWith({ Authorization: { $connection: 'crm_oauth' } }), {
        crm_oauth: v1,
      });
      await svc.runHandler(await claim(runId), ctx());
      const { run, step } = await stepOf(runId);
      expect(run?.status).toBe('succeeded');
      expect(JSON.stringify(step)).not.toContain('at-1');
    }
    expect(endpoint.calls).toEqual([{ config: OAUTH_CONFIG, secret: 'client-secret-1' }]);
    expect(sent.map((r) => r.headers['Authorization'])).toEqual(['Bearer at-1', 'Bearer at-1']);
    // Stored sealed: neither the token nor the client secret is readable anywhere in the database.
    const dump = await db.pool.query<{ t: string }>(
      `SELECT string_agg(t::text, ' ') AS t FROM (
         SELECT encode(ciphertext, 'escape') AS t FROM connection_tokens
         UNION ALL SELECT s::text FROM steps s UNION ALL SELECT r::text FROM runs r) x`,
    );
    expect(dump.rows[0]?.t).not.toContain('at-1');
    expect(dump.rows[0]?.t).not.toContain('client-secret-1');
  });

  it('REQ-466: two workers needing a token at once make one token call and send the same token', async () => {
    const v1 = await oauthConnection('crm_pair');
    const endpoint = tokenEndpoint(300);
    const def = callWith({ Authorization: { $connection: 'crm_pair' } });
    const a = await trigger(def, { crm_pair: v1 });
    const b = await trigger(callWith({ Authorization: { $connection: 'crm_pair' } }), {
      crm_pair: v1,
    });
    const first = await leases.claim();
    const second = await leases.claim();
    if (first === null || second === null) throw new Error('both runs should be claimable');
    expect(new Set([first.runId, second.runId])).toEqual(new Set([a, b]));
    await Promise.all([
      oauthService(endpoint.fetchToken, 'w1').runHandler(first, ctx()),
      oauthService(endpoint.fetchToken, 'w2').runHandler(second, ctx()),
    ]);
    expect(endpoint.calls).toHaveLength(1);
    expect(sent.map((r) => r.headers['Authorization'])).toEqual(['Bearer at-1', 'Bearer at-1']);
    expect((await stepOf(a)).run?.status).toBe('succeeded');
    expect((await stepOf(b)).run?.status).toBe('succeeded');
  });

  it('REQ-466: a new version gets its own token, so a rotated secret takes effect for new runs', async () => {
    await oauthConnection('crm_rotate', 'old-secret');
    const v2 = await oauthConnection('crm_rotate', 'new-secret');
    const endpoint = tokenEndpoint();
    const runId = await trigger(callWith({ Authorization: { $connection: 'crm_rotate' } }), {
      crm_rotate: v2,
    });
    await oauthService(endpoint.fetchToken, 'w1').runHandler(await claim(runId), ctx());
    expect(endpoint.calls.map((c) => c.secret)).toEqual(['new-secret']);
  });

  it('REQ-466: a refused token call fails the step permanently and nothing reaches the step URL', async () => {
    const v1 = await oauthConnection('crm_refused');
    const endpoint = tokenEndpoint(0, () => {
      throw new UpstreamError(
        'upstream_http',
        'permanent',
        'token endpoint answered 401 (invalid_client)',
        {
          status: 401,
        },
      );
    });
    const runId = await trigger(callWith({ Authorization: { $connection: 'crm_refused' } }), {
      crm_refused: v1,
    });
    await oauthService(endpoint.fetchToken, 'w1').runHandler(await claim(runId), ctx());
    const { run, step } = await stepOf(runId);
    expect(sent).toEqual([]);
    expect(run?.status).toBe('failed');
    expect(step?.error).toEqual({
      code: 'connection_token_failed',
      message: 'connection crm_refused: token endpoint answered 401 (invalid_client)',
    });
    // The lease went back, so the next try needn't wait it out.
    const lease = await db.pool.query<{ lease_owner: string | null }>(
      `SELECT lease_owner FROM connection_tokens WHERE name = 'crm_refused'`,
    );
    expect(lease.rows[0]?.lease_owner).toBeNull();
  });

  it('REQ-466: a token endpoint that is down fails the step as retryable and sends nothing', async () => {
    const v1 = await oauthConnection('crm_down');
    const endpoint = tokenEndpoint(0, () => {
      throw new UpstreamError('upstream_http', 'transient', 'token endpoint answered 503', {
        status: 503,
      });
    });
    const runId = await trigger(callWith({ Authorization: { $connection: 'crm_down' } }), {
      crm_down: v1,
    });
    await oauthService(endpoint.fetchToken, 'w1').runHandler(await claim(runId), ctx());
    const { run, step } = await stepOf(runId);
    expect(sent).toEqual([]);
    expect(run?.status).toBe('running');
    expect(step).toMatchObject({
      status: 'retry_wait',
      error: { code: 'connection_token_failed' },
    });
  });

  it('REQ-466: a worker that finds another holding the refresh lease waits, then retries rather than calling too', async () => {
    const v1 = await oauthConnection('crm_held');
    await db.pool.query(
      `INSERT INTO connection_tokens (workspace_id, name, version, lease_owner, lease_expires_at)
       VALUES ($1, 'crm_held', $2, 'other-worker', now() + interval '30 seconds')`,
      [WS, v1],
    );
    const endpoint = tokenEndpoint();
    const tokens = createOAuth2Tokens({
      uow: createUnitOfWork(kysely, (ex) => ({
        connectionTokens: createConnectionTokenRepository(ex),
      })),
      cipher: createLocalSecretCipher(KEK),
      fetchToken: endpoint.fetchToken,
      owner: 'w1',
      log,
      waitMs: 100,
      pollMs: 20,
    });
    const got = await tokens.token(
      WS,
      'crm_held',
      v1,
      { type: 'oauth2_client_credentials', config: OAUTH_CONFIG, secrets: { client_secret: 'x' } },
      Buffer.alloc(32),
      new AbortController().signal,
    );
    expect(got).toEqual({
      ok: false,
      result: {
        kind: 'failed',
        class: 'transient',
        error: {
          code: 'connection_token_failed',
          message: 'connection crm_held is still getting a token on another worker',
        },
      },
    });
    expect(endpoint.calls).toEqual([]);
  });

  it('REQ-466: an oauth2 connection in any header but Authorization fails as connection_unusable', async () => {
    const v1 = await oauthConnection('crm_header');
    const endpoint = tokenEndpoint();
    const runId = await trigger(
      callWith({ 'X-Api-Key': { $connection: 'crm_header' } }, undefined, false),
      { crm_header: v1 },
    );
    await oauthService(endpoint.fetchToken, 'w1').runHandler(await claim(runId), ctx());
    const { step } = await stepOf(runId);
    expect(step?.error?.code).toBe('connection_unusable');
    expect(endpoint.calls).toEqual([]);
    expect(sent).toEqual([]);
  });

  it('REQ-466: a run that pins an oauth2 version needs oauth2_connections, so an older worker never claims it', async () => {
    const v1 = await oauthConnection('crm_needs');
    const runId = await trigger(callWith({ Authorization: { $connection: 'crm_needs' } }), {
      crm_needs: v1,
    });
    const needs = await db.pool.query<{ required_features: string[] }>(
      'SELECT required_features FROM runs WHERE id = $1',
      [runId],
    );
    expect(needs.rows[0]?.required_features).toEqual(['connection_refs', 'oauth2_connections']);
    const older = createLeaseService(
      uow,
      {
        owner: 'w-pre-oauth2',
        leaseMs: 30_000,
        heartbeatMs: 5_000,
        maxReclaims: 10,
        features: ['secret_refs', 'connection_refs', 'http_request_params'],
      },
      { log },
    );
    expect(await older.claim()).toBeNull();
    expect((await claim(runId)).runId).toBe(runId);
  });

  it('REQ-466: a disabled oauth2 connection fails as connection_disabled with no token call', async () => {
    const v1 = await oauthConnection('crm_off');
    const endpoint = tokenEndpoint();
    const runId = await trigger(callWith({ Authorization: { $connection: 'crm_off' } }), {
      crm_off: v1,
    });
    await db.pool.query(`UPDATE connections SET status = 'disabled' WHERE name = 'crm_off'`);
    await oauthService(endpoint.fetchToken, 'w1').runHandler(await claim(runId), ctx());
    const { run } = await stepOf(runId);
    expect(run).toMatchObject({ status: 'failed', error: { code: 'connection_disabled' } });
    expect(endpoint.calls).toEqual([]);
    expect(sent).toEqual([]);
  });

  it('REQ-466: a step URL the version does not allow fails as destination_blocked before any token call', async () => {
    const v1 = await put('crm_narrow', {
      type: 'oauth2_client_credentials',
      config: OAUTH_CONFIG,
      secrets: { client_secret: 'client-secret-1' },
      origins: ['https://only.example.test:443'],
    });
    const endpoint = tokenEndpoint();
    const runId = await trigger(callWith({ Authorization: { $connection: 'crm_narrow' } }), {
      crm_narrow: v1,
    });
    await oauthService(endpoint.fetchToken, 'w1').runHandler(await claim(runId), ctx());
    const { run } = await stepOf(runId);
    expect(run).toMatchObject({ status: 'failed', error: { code: 'destination_blocked' } });
    expect(endpoint.calls).toEqual([]);
    expect(sent).toEqual([]);
  });

  it('REQ-466: neither the access token nor the client secret appears in any log line, at trace level', async () => {
    const v1 = await oauthConnection('crm_logged', 'client-secret-logged');
    const endpoint = tokenEndpoint();
    const lines: string[] = [];
    const captured = pino({ level: 'trace' }, { write: (line: string) => lines.push(line) });
    const runId = await trigger(callWith({ Authorization: { $connection: 'crm_logged' } }), {
      crm_logged: v1,
    });
    await oauthService(endpoint.fetchToken, 'w1').runHandler(await claim(runId), {
      ...ctx(),
      log: captured,
    });
    expect((await stepOf(runId)).run?.status).toBe('succeeded');
    expect(lines.length).toBeGreaterThan(0);
    const logged = lines.join('');
    expect(logged).not.toMatch(/\bat-1\b/);
    expect(logged).not.toContain('client-secret-logged');
  });
});

const CONSENT_CONFIG = {
  ...OAUTH_CONFIG,
  authorize_url: 'https://auth.example.test/oauth/authorize',
};

async function consentConnection(
  name: string,
  secret = 'client-secret-1',
  config: Record<string, string> = CONSENT_CONFIG,
): Promise<number> {
  return put(name, {
    type: 'oauth2_authorization_code',
    config,
    secrets: { client_secret: secret },
  });
}

/** Stores a consent as the api's callback does, sealed under the workspace key. */
async function consent(
  name: string,
  opts: { access?: string; refresh?: string | null; due?: boolean; clientId?: string } = {},
): Promise<void> {
  const cipher = createLocalSecretCipher(KEK);
  const work = createUnitOfWork(kysely, (ex) => ({
    secrets: createSecretRepository(ex, { workspaceId: WS }),
  }));
  const dataKey = await work.transaction(async ({ secrets }) => {
    const stored = await secrets.lockKey();
    if (stored === null) throw new Error('no workspace key');
    return { ok: true, key: await cipher.unwrap(WS, stored) };
  });
  const refresh = opts.refresh === undefined ? 'rt-1' : opts.refresh;
  await createConnectionGrantRepository(kysely).grant(WS, {
    name,
    clientId: opts.clientId ?? CONSENT_CONFIG.client_id,
    tokenUrl: CONSENT_CONFIG.token_url,
    version: 1,
    grantedBy: null,
    access: cipher.seal(
      dataKey.key,
      connectionGrantRef(WS, name, 'access'),
      opts.access ?? 'gat-0',
    ),
    expiresInSeconds: 3_600,
    refresh:
      refresh === null
        ? null
        : cipher.seal(dataKey.key, connectionGrantRef(WS, name, 'refresh'), refresh),
  });
  if (opts.due === true) {
    await db.pool.query(
      `UPDATE connection_grants SET refresh_at = now() - interval '1 second' WHERE name = $1`,
      [name],
    );
  }
}

/** Counts refresh calls; answers with numbered tokens, rotating the refresh token when asked. */
function refreshEndpoint(
  opts: { delayMs?: number; rotate?: boolean; refuse?: boolean; fail?: UpstreamError } = {},
) {
  const calls: { secret: string; refreshToken: string }[] = [];
  const refresh: RefreshToken = async (_config, secret, refreshToken) => {
    calls.push({ secret, refreshToken });
    await new Promise((r) => setTimeout(r, opts.delayMs ?? 0));
    if (opts.fail !== undefined) throw opts.fail;
    if (opts.refuse === true) return { kind: 'invalid_grant' };
    const n = String(calls.length);
    return {
      kind: 'issued',
      token: {
        accessToken: `gat-${n}`,
        expiresInSeconds: 3_600,
        ...(opts.rotate === true ? { refreshToken: `rt-rotated-${n}` } : {}),
      },
    };
  };
  return { calls, refresh };
}

async function grantRow(name: string) {
  const res = await db.pool.query<{
    status: string;
    revoked_reason: string | null;
    lease_owner: string | null;
  }>('SELECT status, revoked_reason, lease_owner FROM connection_grants WHERE name = $1', [name]);
  return res.rows[0];
}

describe('oauth2 authorization-code connections (REQ-466 part two)', () => {
  const noFetch = tokenEndpoint();

  it('REQ-466: a step sends the consent access token as a bearer, with no refresh while it is fresh', async () => {
    const v1 = await consentConnection('mail_fresh');
    await consent('mail_fresh');
    const endpoint = refreshEndpoint();
    const runId = await trigger(callWith({ Authorization: { $connection: 'mail_fresh' } }), {
      mail_fresh: v1,
    });
    await oauthService(noFetch.fetchToken, 'w1', endpoint.refresh).runHandler(
      await claim(runId),
      ctx(),
    );
    expect((await stepOf(runId)).run?.status).toBe('succeeded');
    expect(sent.map((r) => r.headers['Authorization'])).toEqual(['Bearer gat-0']);
    expect(endpoint.calls).toEqual([]);
    expect(noFetch.calls).toEqual([]);
  });

  it('REQ-466: a run that pins a consent connection needs oauth2_consent, so a part-one worker never claims it', async () => {
    const v1 = await consentConnection('mail_needs');
    const runId = await trigger(callWith({ Authorization: { $connection: 'mail_needs' } }), {
      mail_needs: v1,
    });
    const needs = await db.pool.query<{ required_features: string[] }>(
      'SELECT required_features FROM runs WHERE id = $1',
      [runId],
    );
    expect(needs.rows[0]?.required_features).toEqual(['connection_refs', 'oauth2_consent']);
    const partOne = createLeaseService(
      uow,
      {
        owner: 'w-part-one',
        leaseMs: 30_000,
        heartbeatMs: 5_000,
        maxReclaims: 10,
        features: ['secret_refs', 'connection_refs', 'http_request_params', 'oauth2_connections'],
      },
      { log },
    );
    expect(await partOne.claim()).toBeNull();
    expect((await claim(runId)).runId).toBe(runId);
  });

  it('REQ-466: two workers finding the token due make one refresh call, and a rotated refresh token is kept', async () => {
    const v1 = await consentConnection('mail_due');
    await consent('mail_due', { due: true });
    const endpoint = refreshEndpoint({ delayMs: 100, rotate: true });
    const a = await trigger(callWith({ Authorization: { $connection: 'mail_due' } }), {
      mail_due: v1,
    });
    const b = await trigger(callWith({ Authorization: { $connection: 'mail_due' } }), {
      mail_due: v1,
    });
    const [la, lb] = [await claim(a), await claim(b)];
    await Promise.all([
      oauthService(noFetch.fetchToken, 'w1', endpoint.refresh).runHandler(la, ctx()),
      oauthService(noFetch.fetchToken, 'w2', endpoint.refresh).runHandler(lb, ctx()),
    ]);
    expect(endpoint.calls).toEqual([{ secret: 'client-secret-1', refreshToken: 'rt-1' }]);
    expect(sent.map((r) => r.headers['Authorization'])).toEqual(['Bearer gat-1', 'Bearer gat-1']);
    // The next refresh uses the rotated token, so the provider's old one is never sent again.
    await db.pool.query(
      `UPDATE connection_grants SET refresh_at = now() - interval '1 second' WHERE name = 'mail_due'`,
    );
    const c = await trigger(callWith({ Authorization: { $connection: 'mail_due' } }), {
      mail_due: v1,
    });
    await oauthService(noFetch.fetchToken, 'w1', endpoint.refresh).runHandler(
      await claim(c),
      ctx(),
    );
    expect(endpoint.calls.at(-1)).toEqual({
      secret: 'client-secret-1',
      refreshToken: 'rt-rotated-1',
    });
    const dump = await db.pool.query<{ t: string }>(
      `SELECT concat(encode(access_ciphertext, 'escape'), encode(refresh_ciphertext, 'escape')) AS t
       FROM connection_grants WHERE name = 'mail_due'`,
    );
    expect(dump.rows[0]?.t).not.toContain('gat-');
    expect(dump.rows[0]?.t).not.toContain('rt-rotated');
  });

  it('REQ-466: a refused refresh token revokes the grant and fails the step as connection_consent_required', async () => {
    const v1 = await consentConnection('mail_refused');
    await consent('mail_refused', { due: true });
    const endpoint = refreshEndpoint({ refuse: true });
    const runId = await trigger(callWith({ Authorization: { $connection: 'mail_refused' } }), {
      mail_refused: v1,
    });
    await oauthService(noFetch.fetchToken, 'w1', endpoint.refresh).runHandler(
      await claim(runId),
      ctx(),
    );
    const { run, step } = await stepOf(runId);
    expect(sent).toEqual([]);
    expect(run?.status).toBe('failed');
    expect(step?.error?.code).toBe('connection_consent_required');
    expect(await grantRow('mail_refused')).toEqual({
      status: 'revoked',
      revoked_reason: 'invalid_grant',
      lease_owner: null,
    });
  });

  it('REQ-466: an access token that ran out with no refresh token marks the grant expired', async () => {
    const v1 = await consentConnection('mail_norefresh');
    await consent('mail_norefresh', { due: true, refresh: null });
    const endpoint = refreshEndpoint();
    const runId = await trigger(callWith({ Authorization: { $connection: 'mail_norefresh' } }), {
      mail_norefresh: v1,
    });
    await oauthService(noFetch.fetchToken, 'w1', endpoint.refresh).runHandler(
      await claim(runId),
      ctx(),
    );
    expect((await stepOf(runId)).step?.error?.code).toBe('connection_consent_required');
    expect(endpoint.calls).toEqual([]);
    expect(await grantRow('mail_norefresh')).toEqual({
      status: 'revoked',
      revoked_reason: 'expired',
      lease_owner: null,
    });
  });

  it('REQ-466: no consent, or one for another client id, fails as connection_consent_required with no call', async () => {
    const endpoint = refreshEndpoint();
    const none = await consentConnection('mail_none');
    const other = await consentConnection('mail_other');
    await consent('mail_other', { clientId: 'someone-else' });
    for (const [name, v] of [
      ['mail_none', none],
      ['mail_other', other],
    ] as const) {
      const runId = await trigger(callWith({ Authorization: { $connection: name } }), {
        [name]: v,
      });
      await oauthService(noFetch.fetchToken, 'w1', endpoint.refresh).runHandler(
        await claim(runId),
        ctx(),
      );
      const { run, step } = await stepOf(runId);
      expect(run?.status, name).toBe('failed');
      expect(step?.error?.code, name).toBe('connection_consent_required');
    }
    expect(endpoint.calls).toEqual([]);
    expect(sent).toEqual([]);
  });

  it('REQ-466: a new version with a rotated secret keeps the consent and refreshes with the new secret', async () => {
    await consentConnection('mail_rotate', 'old-secret');
    await consent('mail_rotate', { due: true });
    const v2 = await consentConnection('mail_rotate', 'new-secret');
    const endpoint = refreshEndpoint();
    const runId = await trigger(callWith({ Authorization: { $connection: 'mail_rotate' } }), {
      mail_rotate: v2,
    });
    await oauthService(noFetch.fetchToken, 'w1', endpoint.refresh).runHandler(
      await claim(runId),
      ctx(),
    );
    expect((await stepOf(runId)).run?.status).toBe('succeeded');
    expect(endpoint.calls).toEqual([{ secret: 'new-secret', refreshToken: 'rt-1' }]);
  });
  it('REQ-466: a disconnected consent, or one for another token URL, fails as connection_consent_required with no call', async () => {
    const endpoint = refreshEndpoint();
    const gone = await consentConnection('mail_gone');
    await consent('mail_gone');
    await createConnectionGrantRepository(kysely).disconnect(WS, 'mail_gone');
    const moved = await consentConnection('mail_moved', 'client-secret-1', {
      ...CONSENT_CONFIG,
      token_url: 'https://other-auth.example.test/oauth/token',
    });
    await consent('mail_moved');
    for (const [name, v] of [
      ['mail_gone', gone],
      ['mail_moved', moved],
    ] as const) {
      const runId = await trigger(callWith({ Authorization: { $connection: name } }), {
        [name]: v,
      });
      await oauthService(noFetch.fetchToken, 'w1', endpoint.refresh).runHandler(
        await claim(runId),
        ctx(),
      );
      const { run, step } = await stepOf(runId);
      expect(run?.status, name).toBe('failed');
      expect(step?.error?.code, name).toBe('connection_consent_required');
    }
    expect(endpoint.calls).toEqual([]);
    expect(sent).toEqual([]);
  });

  it('REQ-466: a refresh endpoint that is down retries the step and keeps the consent, with the lease given back', async () => {
    const v1 = await consentConnection('mail_down');
    await consent('mail_down', { due: true });
    const endpoint = refreshEndpoint({
      fail: new UpstreamError('upstream_http', 'transient', 'token endpoint answered 503', {
        status: 503,
      }),
    });
    const runId = await trigger(callWith({ Authorization: { $connection: 'mail_down' } }), {
      mail_down: v1,
    });
    await oauthService(noFetch.fetchToken, 'w1', endpoint.refresh).runHandler(
      await claim(runId),
      ctx(),
    );
    const { run, step } = await stepOf(runId);
    expect(sent).toEqual([]);
    expect(run?.status).toBe('running');
    expect(step).toMatchObject({
      status: 'retry_wait',
      error: { code: 'connection_token_failed' },
    });
    expect(await grantRow('mail_down')).toEqual({
      status: 'granted',
      revoked_reason: null,
      lease_owner: null,
    });
  });

  it('REQ-466: a refresh refused for another reason fails the step permanently but keeps the consent', async () => {
    const v1 = await consentConnection('mail_badclient');
    await consent('mail_badclient', { due: true });
    const endpoint = refreshEndpoint({
      fail: new UpstreamError(
        'upstream_http',
        'permanent',
        'token endpoint answered 401 (invalid_client)',
        { status: 401 },
      ),
    });
    const runId = await trigger(callWith({ Authorization: { $connection: 'mail_badclient' } }), {
      mail_badclient: v1,
    });
    await oauthService(noFetch.fetchToken, 'w1', endpoint.refresh).runHandler(
      await claim(runId),
      ctx(),
    );
    const { run, step } = await stepOf(runId);
    expect(run?.status).toBe('failed');
    expect(step?.error?.code).toBe('connection_token_failed');
    expect(await grantRow('mail_badclient')).toEqual({
      status: 'granted',
      revoked_reason: null,
      lease_owner: null,
    });
  });

  it('REQ-466: a worker that finds another refreshing the consent waits, then retries rather than calling too', async () => {
    await consentConnection('mail_held');
    await consent('mail_held', { due: true });
    await db.pool.query(
      `UPDATE connection_grants SET lease_owner = 'other-worker', lease_expires_at = now() + interval '30 seconds'
       WHERE name = 'mail_held'`,
    );
    const endpoint = refreshEndpoint();
    const tokens = createOAuth2Tokens({
      uow: createUnitOfWork(kysely, (ex) => ({
        connectionTokens: createConnectionTokenRepository(ex),
      })),
      cipher: createLocalSecretCipher(KEK),
      fetchToken: noFetch.fetchToken,
      owner: 'w1',
      log,
      waitMs: 100,
      pollMs: 20,
      grants: {
        uow: createUnitOfWork(kysely, (ex) => ({
          connectionGrants: createConnectionGrantRepository(ex),
        })),
        refresh: endpoint.refresh,
      },
    });
    const got = await tokens.grantToken(
      WS,
      'mail_held',
      {
        type: 'oauth2_authorization_code',
        config: CONSENT_CONFIG,
        secrets: { client_secret: 'client-secret-1' },
      },
      Buffer.alloc(32),
      new AbortController().signal,
    );
    expect(got).toMatchObject({
      ok: false,
      result: { class: 'transient', error: { code: 'connection_token_failed' } },
    });
    expect(endpoint.calls).toEqual([]);
  });

  it('REQ-466: no access or refresh token appears in any log line at trace level, or in the step rows', async () => {
    const v1 = await consentConnection('mail_logged');
    await consent('mail_logged', { due: true, access: 'gat-logged', refresh: 'rt-logged' });
    const endpoint = refreshEndpoint({ rotate: true });
    const lines: string[] = [];
    const captured = pino({ level: 'trace' }, { write: (line: string) => lines.push(line) });
    const runId = await trigger(callWith({ Authorization: { $connection: 'mail_logged' } }), {
      mail_logged: v1,
    });
    await oauthService(noFetch.fetchToken, 'w1', endpoint.refresh).runHandler(await claim(runId), {
      ...ctx(),
      log: captured,
    });
    expect((await stepOf(runId)).run?.status).toBe('succeeded');
    expect(lines.length).toBeGreaterThan(0);
    const steps = await db.pool.query<{ t: string }>(
      'SELECT row_to_json(s)::text AS t FROM steps s WHERE run_id = $1',
      [runId],
    );
    const seen = lines.join('') + steps.rows.map((r) => r.t).join('');
    for (const secret of ['gat-logged', 'rt-logged', 'gat-1', 'rt-rotated-1']) {
      expect(seen).not.toContain(secret);
    }
  });
});

/** A target that answers 401 to the first `refusals` calls, then 200; records every call. */
function refusingTarget(refusals: number): SideEffectClient {
  let left = refusals;
  return {
    send(req) {
      sent.push(req);
      if (left > 0) {
        left -= 1;
        return Promise.reject(
          new UpstreamError('upstream_http', 'permanent', 'HTTP 401', { status: 401 }),
        );
      }
      return Promise.resolve({ status: 200, body: { ok: true }, replayed: false });
    },
  };
}

describe('a 401 from the step target (REQ-466 part three)', () => {
  const noFetch = tokenEndpoint();

  it('REQ-466: a client-credentials token the target refuses is refreshed once and the call sent again with the same key', async () => {
    const v1 = await oauthConnection('crm_revoked');
    const endpoint = tokenEndpoint();
    const runId = await trigger(callWith({ Authorization: { $connection: 'crm_revoked' } }), {
      crm_revoked: v1,
    });
    await oauthService(endpoint.fetchToken, 'w1', undefined, refusingTarget(1)).runHandler(
      await claim(runId),
      ctx(),
    );
    expect((await stepOf(runId)).run?.status).toBe('succeeded');
    expect(endpoint.calls).toHaveLength(2);
    expect(sent.map((r) => r.headers['Authorization'])).toEqual(['Bearer at-1', 'Bearer at-2']);
    expect(new Set(sent.map((r) => r.idempotencyKey)).size).toBe(1);
    expect(sent[0]?.idempotencyKey).toBe(`${runId}:1`);
  });

  it('REQ-466: a consent with no refresh token keeps its grant on a 401, and the refused token is not sent again', async () => {
    const v1 = await consentConnection('mail_once');
    await consent('mail_once', { refresh: null });
    const endpoint = refreshEndpoint();
    const runId = await trigger(callWith({ Authorization: { $connection: 'mail_once' } }), {
      mail_once: v1,
    });
    await oauthService(noFetch.fetchToken, 'w1', endpoint.refresh, refusingTarget(5)).runHandler(
      await claim(runId),
      ctx(),
    );
    const { step } = await stepOf(runId);
    expect(step?.error).toMatchObject({ code: 'upstream_http', status: 401 });
    expect(sent).toHaveLength(1);
    expect(endpoint.calls).toEqual([]);
    expect(await grantRow('mail_once')).toEqual({
      status: 'granted',
      revoked_reason: null,
      lease_owner: null,
    });
  });

  it('REQ-466: both calls stay in the step history, and no token reaches a log line or the step row', async () => {
    const v1 = await oauthConnection('crm_history');
    const endpoint = tokenEndpoint();
    const lines: string[] = [];
    const captured = pino({ level: 'trace' }, { write: (line: string) => lines.push(line) });
    const runId = await trigger(callWith({ Authorization: { $connection: 'crm_history' } }), {
      crm_history: v1,
    });
    await oauthService(endpoint.fetchToken, 'w1', undefined, refusingTarget(1)).runHandler(
      await claim(runId),
      { ...ctx(), log: captured },
    );
    const { run, step } = await stepOf(runId);
    expect(run?.status).toBe('succeeded');
    expect(step?.attempts).toEqual([
      expect.objectContaining({ kind: 'http_call', status: 401 }),
      expect.objectContaining({ kind: 'http_call', status: 200 }),
    ]);
    expect(lines.join('')).toContain('refreshing it and sending once more');
    const rows = await db.pool.query<{ t: string }>(
      'SELECT row_to_json(s)::text AS t FROM steps s WHERE run_id = $1',
      [runId],
    );
    const seen = lines.join('') + rows.rows.map((r) => r.t).join('');
    for (const token of ['at-1', 'at-2', 'client-secret-1'])
      expect(seen).not.toMatch(new RegExp(`\\b${token}\\b`));
  });

  it('REQ-466: a consent token the target refuses is refreshed once with the refresh token', async () => {
    const v1 = await consentConnection('mail_revoked');
    await consent('mail_revoked');
    const endpoint = refreshEndpoint();
    const runId = await trigger(callWith({ Authorization: { $connection: 'mail_revoked' } }), {
      mail_revoked: v1,
    });
    await oauthService(noFetch.fetchToken, 'w1', endpoint.refresh, refusingTarget(1)).runHandler(
      await claim(runId),
      ctx(),
    );
    expect((await stepOf(runId)).run?.status).toBe('succeeded');
    expect(endpoint.calls).toEqual([{ secret: 'client-secret-1', refreshToken: 'rt-1' }]);
    expect(sent.map((r) => r.headers['Authorization'])).toEqual(['Bearer gat-0', 'Bearer gat-1']);
  });

  it('REQ-466: a second 401 stands: the step fails as the target answered, after one refresh only', async () => {
    const v1 = await oauthConnection('crm_refusing');
    const endpoint = tokenEndpoint();
    const runId = await trigger(callWith({ Authorization: { $connection: 'crm_refusing' } }), {
      crm_refusing: v1,
    });
    await oauthService(endpoint.fetchToken, 'w1', undefined, refusingTarget(5)).runHandler(
      await claim(runId),
      ctx(),
    );
    const { run, step } = await stepOf(runId);
    expect(run?.status).toBe('failed');
    expect(step?.error).toMatchObject({ code: 'upstream_http', status: 401 });
    expect(sent).toHaveLength(2);
    expect(endpoint.calls).toHaveLength(2);
  });

  it('REQ-572: a step that lists 401 in success_statuses still gets a refused OAuth2 token refreshed once', async () => {
    const v1 = await oauthConnection('crm_listed');
    const endpoint = tokenEndpoint();
    const base = callWith({ Authorization: { $connection: 'crm_listed' } });
    const listed: WorkflowDefinition = {
      ...base,
      nodes: base.nodes.map((n) => ({
        ...n,
        params: { ...n.params, success_statuses: '2xx,4xx' },
      })),
    };
    const runId = await trigger(listed, { crm_listed: v1 });
    let left = 1;
    const answering: SideEffectClient = {
      send(req) {
        sent.push(req);
        if (left > 0 && req.successStatuses?.includes(401) === true) {
          left -= 1;
          return Promise.resolve({ status: 401, body: { error: 'revoked' }, replayed: false });
        }
        return Promise.resolve({ status: 200, body: { ok: true }, replayed: false });
      },
    };
    await oauthService(endpoint.fetchToken, 'w1', undefined, answering).runHandler(
      await claim(runId),
      ctx(),
    );
    const { run, step } = await stepOf(runId);
    expect(run?.status).toBe('succeeded');
    expect(step?.attempts).toEqual([
      expect.objectContaining({ kind: 'http_call', status: 401 }),
      expect.objectContaining({ kind: 'http_call', status: 200 }),
    ]);
    expect(sent).toHaveLength(2);
    expect(endpoint.calls).toHaveLength(2);
  });

  it('REQ-466: a 401 to a plain bearer connection is not sent again', async () => {
    const v1 = await put('plain_401', { type: 'bearer', secrets: { token: 'tok-plain' } });
    const runId = await trigger(callWith({ Authorization: { $connection: 'plain_401' } }), {
      plain_401: v1,
    });
    await oauthService(noFetch.fetchToken, 'w1', undefined, refusingTarget(1)).runHandler(
      await claim(runId),
      ctx(),
    );
    expect((await stepOf(runId)).step?.error).toMatchObject({ status: 401 });
    expect(sent).toHaveLength(1);
  });

  it('REQ-466: a 401 to a token another worker already replaced costs no second refresh', async () => {
    const v1 = await oauthConnection('crm_replaced');
    const endpoint = tokenEndpoint();
    const runId = await trigger(callWith({ Authorization: { $connection: 'crm_replaced' } }), {
      crm_replaced: v1,
    });
    // The target refuses at-1; before this worker reacts, another has stored at-2.
    let replaced = false;
    const target: SideEffectClient = {
      async send(req) {
        sent.push(req);
        if (!replaced) {
          replaced = true;
          await db.pool.query(
            `UPDATE connection_tokens SET ciphertext = $1 WHERE name = 'crm_replaced'`,
            [await sealedToken('crm_replaced', v1, 'at-other')],
          );
          throw new UpstreamError('upstream_http', 'permanent', 'HTTP 401', { status: 401 });
        }
        return { status: 200, body: { ok: true }, replayed: false };
      },
    };
    await oauthService(endpoint.fetchToken, 'w1', undefined, target).runHandler(
      await claim(runId),
      ctx(),
    );
    expect((await stepOf(runId)).run?.status).toBe('succeeded');
    expect(endpoint.calls).toHaveLength(1);
    expect(sent.map((r) => r.headers['Authorization'])).toEqual(['Bearer at-1', 'Bearer at-other']);
  });
});

/** A token sealed as the worker stores it for one version. */
async function sealedToken(name: string, version: number, token: string): Promise<Buffer> {
  const cipher = createLocalSecretCipher(KEK);
  const key = await createUnitOfWork(kysely, (ex) => ({
    secrets: createSecretRepository(ex, { workspaceId: WS }),
  })).transaction(async ({ secrets }) => {
    const stored = await secrets.lockKey();
    if (stored === null) throw new Error('no workspace key');
    return { ok: true, key: await cipher.unwrap(WS, stored) };
  });
  return cipher.seal(key.key, connectionTokenRef(WS, name, version), token);
}
