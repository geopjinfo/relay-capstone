import { spawn, type ChildProcess } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { createLocalSecretCipher, ProviderKeyList } from '@relay/clients';
import { z } from 'zod';
import { AiRunKey, RUN_KEY_SEAL_NAME, Run, TriggerResponse } from '@relay/contract';
import {
  createAccessRepository,
  createAuditRepository,
  createSessionRepository,
  createUnitOfWork,
  createUserRepository,
  DEFAULT_ORG_ID,
  DEFAULT_SCOPE,
  DEFAULT_WORKSPACE_ID,
} from '@relay/db';
import { hashSessionToken, mintSessionToken } from '../../../api/src/lib/session-token.js';
import { createLogger } from '../../../api/src/observability/logger.js';
import { createUserAdminService } from '../../../api/src/services/user-admin-service.js';
import { AUTH, startApi, TOKEN, type ApiHarness } from '../../../api/test/support/api-harness.js';
import { createTestDatabase, type TestDatabase } from '../../../../test/harness/test-db.js';
import { spawnWorker, type WorkerProcess } from '../../../../test/harness/worker-process.js';
import { migratePrism } from '../../src/migrate.js';
import { ECHO_KEY, startTlsProvider, type TlsProvider } from '../support/tls-provider.js';

// REQ-427 part one, D-1646: every secret the BYOK chain handles goes through the real api, the
// gateway as main.ts composes it and a real worker, all logging at their most verbose level with
// spans exported and prompt capture on. Then the logs, the exported spans, the api's answers and
// every row in the database are searched for each secret. Each haystack must also hold a marker
// the scenario put there, so an empty or truncated capture can't pass.

const APP_DIR = fileURLToPath(new URL('../..', import.meta.url));
const WORKER = '../../apps/worker/src/main.ts';
const ADMIN_TOKEN = `prism-admin-${randomBytes(24).toString('hex')}`;
const RELAY_KEK = randomBytes(32).toString('base64');
const PRISM_KEK = randomBytes(32).toString('base64');
const MARKER = `leak-marker-${randomUUID()}`;
const ROUTE = 'leak-route';
const MODEL = 'chat-model';
const SCHEMA = {
  type: 'object',
  properties: { category: { type: 'string', enum: ['refund', 'question'] } },
  required: ['category'],
  additionalProperties: false,
};
const providerKey = () => `sk-leak-${randomBytes(20).toString('hex')}`;
const firstKey = providerKey();
const secondKey = providerKey();
const rejectedKey = providerKey();
const BUILT_IN_KEY = `relay-built-in-${randomBytes(16).toString('hex')}`;

interface Gateway {
  readonly url: string;
  readonly output: () => string;
  stop(): Promise<void>;
}

function spawnGateway(env: Record<string, string>): Promise<Gateway> {
  const child: ChildProcess = spawn(
    process.execPath,
    ['--import', 'tsx', '--conditions=@relay/source', 'test/support/connections-gateway.ts'],
    { cwd: APP_DIR, env: { PATH: process.env['PATH'] ?? '', ...env }, stdio: 'pipe' },
  );
  let out = '';
  const exited = new Promise<void>((resolve) =>
    child.once('close', () => {
      resolve();
    }),
  );
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error(`gateway did not start\n${out}`));
    }, 30_000);
    const onData = (b: Buffer) => {
      out += b.toString('utf8');
      const match = /"url":"(http:\/\/127\.0\.0\.1:\d+)"[^\n]*"msg":"test gateway listening"/.exec(
        out,
      );
      if (match?.[1] === undefined) return;
      clearTimeout(timer);
      resolve({
        url: match[1],
        output: () => out,
        // SIGTERM lets it flush its log; SIGKILL only if it hangs.
        stop: async () => {
          child.kill('SIGTERM');
          const hung = setTimeout(() => child.kill('SIGKILL'), 10_000);
          await exited;
          clearTimeout(hung);
        },
      });
    };
    child.stdout?.on('data', onData);
    child.stderr?.on('data', onData);
    child.once('exit', (code) => {
      clearTimeout(timer);
      reject(new Error(`gateway exited (${String(code)})\n${out}`));
    });
  });
}

/** Takes OTLP/HTTP trace exports and keeps each body's raw bytes. */
async function startSpanSink(): Promise<{ url: string; bodies: Buffer[]; close(): Promise<void> }> {
  const bodies: Buffer[] = [];
  const server: Server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      if (req.url === '/v1/traces') bodies.push(Buffer.concat(chunks));
      res.writeHead(200, { 'content-type': 'application/json' }).end('{}');
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  if (addr === null || typeof addr === 'string') throw new Error('span sink did not bind');
  return {
    url: `http://127.0.0.1:${String(addr.port)}`,
    bodies,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => {
          resolve();
        });
      }),
  };
}

let tdb: TestDatabase;
let h: ApiHarness;
let provider: TlsProvider;
let gateway: Gateway;
let sink: Awaited<ReturnType<typeof startSpanSink>>;
let worker: WorkerProcess | undefined;
let password = '';
/** Undone last first, so each step's own cleanup runs even if a later step never started. */
const cleanups: (() => Promise<unknown>)[] = [];
const apiLog: string[] = [];
const answers: string[] = [];
const sessionTokens: string[] = [];

async function admin(): Promise<Record<string, string>> {
  const made = await createUserAdminService({
    uow: createUnitOfWork(h.db, (ex) => ({
      users: createUserRepository(ex),
      access: createAccessRepository(ex, DEFAULT_SCOPE),
      audit: createAuditRepository(ex),
    })),
    hasher: {
      hash: () => Promise.reject(new Error('unused')),
      verify: () => Promise.resolve(false),
    },
  }).createSsoOnly({
    email: `key-leak-${randomUUID()}@example.com`,
    displayName: null,
    orgId: DEFAULT_ORG_ID,
    orgRole: 'member',
    workspaceId: DEFAULT_WORKSPACE_ID,
    workspaceRole: 'admin',
  });
  if (!made.ok) throw new Error(made.error.message);
  const minted = mintSessionToken();
  sessionTokens.push(minted.token);
  await createSessionRepository(h.db).create({
    id: `ses_${randomUUID()}`,
    tokenSha256: hashSessionToken(minted.token),
    userId: made.value.userId,
    method: 'oidc',
    expiresAt: new Date(Date.now() + 3_600_000),
    userAgent: null,
  });
  return { cookie: `__Host-relay_session=${minted.token}`, 'x-relay-csrf': '1' };
}

/** Calls the api in process and keeps the answer, which is searched like any log. */
async function call(
  headers: Record<string, string>,
  method: 'GET' | 'POST' | 'PUT',
  url: string,
  body?: unknown,
) {
  const res = await h.app.inject({
    method,
    url,
    headers: body === undefined ? headers : { ...headers, 'content-type': 'application/json' },
    ...(body === undefined ? {} : { payload: JSON.stringify(body) }),
  });
  answers.push(res.body);
  return res;
}

async function waitForEnd(runId: string): Promise<Run> {
  const deadline = Date.now() + 60_000;
  for (;;) {
    const run = Run.parse((await call(AUTH, 'GET', `/runs/${runId}`)).json());
    if (run.status === 'succeeded' || run.status === 'failed') return run;
    if (Date.now() > deadline) throw new Error(`run ${runId} is still ${run.status}`);
    await new Promise((r) => setTimeout(r, 100));
  }
}

async function routedRun(id: string, prompt: string): Promise<Run> {
  const definition = {
    id,
    name: id,
    trigger: { type: 'manual' },
    entry: 'sort',
    limits: { max_steps: 5 },
    ai_routes: { sort: ROUTE },
    nodes: [{ id: 'sort', type: 'ai', params: { prompt, output_schema: SCHEMA }, next: null }],
  };
  expect((await call(AUTH, 'POST', '/workflows', definition)).statusCode).toBe(201);
  expect((await call(AUTH, 'POST', `/workflows/${id}/publish`)).statusCode).toBe(200);
  const res = await call(AUTH, 'POST', `/workflows/${id}/trigger`, { input: {} });
  expect(res.statusCode, res.body).toBe(202);
  return waitForEnd(TriggerResponse.parse(res.json()).run_id);
}

/** Every row of every table in `public` and `prism`, as text: what a pg_dump would hold. */
async function dumpRows(): Promise<string> {
  const tables = await h.tdb.pool.query<{ table_schema: string; table_name: string }>(
    `SELECT table_schema, table_name FROM information_schema.tables
     WHERE table_schema IN ('public', 'prism') AND table_type = 'BASE TABLE'
     ORDER BY 1, 2`,
  );
  const parts: string[] = [];
  for (const { table_schema: schema, table_name: table } of tables.rows) {
    const rows = await h.tdb.pool.query<{ row: string }>(
      `SELECT t::text AS row FROM "${schema}"."${table}" t`,
    );
    parts.push(`-- ${schema}.${table}`, ...rows.rows.map((r) => r.row));
  }
  return parts.join('\n');
}

/** The run key the api sealed, opened the way the worker opens it. */
async function openRunKey(generation: number): Promise<string> {
  const row = await h.tdb.pool.query<{ ciphertext: Buffer }>(
    `SELECT ciphertext FROM ai_run_keys WHERE workspace_id = $1`,
    [DEFAULT_WORKSPACE_ID],
  );
  const wrapped = await h.tdb.pool.query<{ kek_id: string; wrapped_key: Buffer }>(
    `SELECT kek_id, wrapped_key FROM workspace_keys WHERE workspace_id = $1`,
    [DEFAULT_WORKSPACE_ID],
  );
  const stored = row.rows[0];
  const wk = wrapped.rows[0];
  if (stored === undefined || wk === undefined) throw new Error('no run key stored');
  const cipher = createLocalSecretCipher(Buffer.from(RELAY_KEK, 'base64'));
  const dataKey = await cipher.unwrap(DEFAULT_WORKSPACE_ID, {
    kekId: wk.kek_id,
    wrappedKey: wk.wrapped_key,
  });
  const ref = { workspaceId: DEFAULT_WORKSPACE_ID, name: RUN_KEY_SEAL_NAME, version: generation };
  return cipher.open(dataKey, ref, stored.ciphertext);
}

/**
 * The forms a secret could take in a haystack: as is, hex (a `bytea`'s text) and base64 or
 * base64url at each of the three byte offsets it could start at inside a larger encoded value,
 * keeping only the characters that depend on the secret alone.
 */
function formsOf(secret: string): string[] {
  const bytes = Buffer.from(secret, 'utf8');
  const forms = [secret, bytes.toString('hex')];
  for (const pad of [0, 1, 2]) {
    const start = Math.ceil((8 * pad) / 6);
    const end = Math.floor((8 * (pad + bytes.length)) / 6);
    const shifted = Buffer.concat([Buffer.alloc(pad), bytes]);
    for (const encoding of ['base64', 'base64url'] as const) {
      forms.push(shifted.toString(encoding).slice(start, end));
    }
  }
  return forms;
}

beforeAll(async () => {
  provider = await startTlsProvider('{"category":"refund"}');
  cleanups.push(() => provider.stop());
  provider.accepted.add(firstKey);
  provider.accepted.add(secondKey);
  sink = await startSpanSink();
  cleanups.push(() => sink.close());
  tdb = await createTestDatabase();
  cleanups.push(() => tdb.drop());
  await migratePrism({ databaseUrl: tdb.url });
  password = randomBytes(12).toString('hex');
  await tdb.pool.query(`ALTER ROLE prism_gateway LOGIN PASSWORD '${password}'`);
  // The login is cluster-wide, as in the database-role test.
  cleanups.push(() => tdb.pool.query('ALTER ROLE prism_gateway NOLOGIN PASSWORD NULL'));
  const login = new URL(tdb.url);
  login.username = 'prism_gateway';
  login.password = password;
  gateway = await spawnGateway({
    RELAY_PROFILE: 'production',
    NODE_ENV: 'production',
    LOG_LEVEL: 'trace',
    PRISM_DATABASE_URL: login.toString(),
    PRISM_ADMIN_TOKEN: ADMIN_TOKEN,
    PRISM_PROVIDER_CONNECTIONS: 'true',
    PRISM_PROVIDER_KEK: PRISM_KEK,
    PRISM_PROVIDER_ALLOWLIST: JSON.stringify([
      {
        provider: 'leaktest',
        baseUrl: provider.baseUrl,
        prices: {
          [MODEL]: { inputPerMillion: 1_000, outputPerMillion: 2_000, structuredOutput: true },
        },
      },
    ]),
    NODE_EXTRA_CA_CERTS: provider.caFile,
    TEST_CONNECTION_ALLOW: provider.allowEntry,
  });
  cleanups.push(() => gateway.stop());
  h = await startApi({
    database: tdb,
    logger: createLogger(
      { level: 'trace' },
      {
        write: (line: string) => {
          apiLog.push(line);
        },
      },
    ),
    env: {
      RELAY_PROFILE: 'production',
      LOG_LEVEL: 'trace',
      RELAY_LOCAL_LOGIN: 'true',
      RELAY_SECRETS: 'true',
      RELAY_SECRETS_KEK: RELAY_KEK,
      RELAY_AI_GATEWAY: 'true',
      RELAY_PROVIDER_CONNECTIONS: 'true',
      AI_GATEWAY_ADMIN_URL: gateway.url,
      AI_GATEWAY_ADMIN_TOKEN: ADMIN_TOKEN,
    },
  });
  cleanups.push(() => h.close());
}, 120_000);

afterAll(async () => {
  await worker?.kill();
  let first: Error | undefined;
  for (const undo of cleanups.reverse()) {
    try {
      await undo();
    } catch (err) {
      first ??= err instanceof Error ? err : new Error('cleanup failed', { cause: err });
    }
  }
  if (first !== undefined) throw first;
}, 60_000);

it('REQ-427: no provider key, run key or token reaches a log, span, api answer or database row', async () => {
  const headers = await admin();
  const created = await call(headers, 'POST', '/ai/connections', {
    provider: 'leaktest',
    baseUrl: provider.baseUrl,
    models: [MODEL],
    apiKey: firstKey,
  });
  expect(created.statusCode, created.body).toBe(200);
  const connectionId = z.object({ id: z.uuid() }).parse(created.json()).id;
  // The provider answers a wrong key with a 401 that repeats it.
  const wrong = await call(headers, 'POST', '/ai/connections', {
    provider: 'leaktest',
    baseUrl: provider.baseUrl,
    models: [MODEL],
    apiKey: rejectedKey,
  });
  expect(wrong.statusCode, wrong.body).toBe(200);
  const wrongId = z.object({ id: z.uuid() }).parse(wrong.json()).id;
  const sent = provider.prompts.length;
  const refused = await call(headers, 'POST', `/ai/connections/${wrongId}/test`);
  expect(refused.json()).toEqual({ ok: false });
  expect(provider.prompts.length).toBe(sent + 1);

  const rotated = await call(headers, 'POST', `/ai/connections/${connectionId}/keys`, {
    apiKey: secondKey,
  });
  expect(rotated.statusCode, rotated.body).toBeLessThan(300);
  const keys = ProviderKeyList.parse(
    (await call(headers, 'GET', `/ai/connections/${connectionId}/keys`)).json(),
  );
  const previous = keys.keys.find((k) => k.state === 'previous');
  if (previous === undefined) throw new Error('no previous key after rotation');
  const revoked = await call(
    headers,
    'POST',
    `/ai/connections/${connectionId}/keys/${previous.id}/revoke`,
  );
  expect(revoked.statusCode, revoked.body).toBeLessThan(300);
  const enabled = await call(headers, 'PUT', `/ai/connections/${connectionId}/enabled`, {
    enabled: true,
  });
  expect(enabled.statusCode, enabled.body).toBe(200);
  const tested = await call(headers, 'POST', `/ai/connections/${connectionId}/test`);
  expect(tested.json()).toEqual({ ok: true });

  expect((await call(headers, 'PUT', '/ai/capture', { enabled: true })).statusCode).toBe(200);
  const route = await call(headers, 'POST', `/ai/routes/${ROUTE}`, {
    steps: [{ connectionId, model: MODEL, timeoutMs: 10_000, fallback: false }],
  });
  expect(route.statusCode, route.body).toBeLessThan(300);
  const minted = await call(headers, 'POST', '/ai/run-key');
  expect(minted.statusCode, minted.body).toBe(200);
  const runKey = await openRunKey(AiRunKey.parse(minted.json()).generation);

  worker = spawnWorker(WORKER, {
    NODE_ENV: 'production',
    LOG_LEVEL: 'trace',
    DATABASE_URL: h.tdb.url,
    WORKER_ID: 'key-leak',
    WORKER_POLL_MS: '100',
    // Retries stay on, each one another chance to leak; only the wait between them is short.
    RETRY_BASE_MS: '100',
    RETRY_CAP_MS: '200',
    RELAY_PROFILE: 'production',
    RELAY_SECRETS: 'true',
    RELAY_SECRETS_KEK: RELAY_KEK,
    RELAY_AI_GATEWAY: 'true',
    RELAY_PROVIDER_CONNECTIONS: 'true',
    AI_PROVIDER: 'prism',
    AI_BASE_URL: `${gateway.url}/v1`,
    AI_API_KEY: BUILT_IN_KEY,
    AI_MODEL: 'alpha-small',
    OTEL_ENABLED: 'true',
    // REQ-377: prompts and answers on spans too, the most a worker's spans can hold.
    OTEL_INSTRUMENTATION_GENAI_CAPTURE_MESSAGE_CONTENT: 'true',
    OTEL_EXPORTER_OTLP_ENDPOINT: sink.url,
  });
  const ok = await routedRun('wf_key_leak_ok', `Sort ticket ${MARKER}`);
  expect(ok.status, JSON.stringify(ok)).toBe('succeeded');
  // The provider repeats the accepted key in its answer; the gateway must refuse that answer.
  const echoed = await routedRun('wf_key_leak_echo', `Sort ticket ${ECHO_KEY}`);
  expect(echoed.status, JSON.stringify(echoed)).toBe('failed');
  expect(echoed.error).toMatchObject({
    code: 'upstream_http',
    node_id: 'sort',
  });
  expect(echoed.error?.message).toContain('unsafe upstream response');
  expect(provider.prompts.some((p) => p.includes(ECHO_KEY))).toBe(true);
  // SIGTERM flushes the span exporter.
  const ran = worker;
  worker = undefined;
  expect(await ran.stop()).toBe(0);
  await ran.drained();
  // Its log is read once it has closed, so pino's async buffer is in it.
  await gateway.stop();

  const workerLog = [...ran.lines.map((line) => JSON.stringify(line)), ...ran.stderr].join('\n');
  const spans = Buffer.concat(sink.bodies).toString('latin1');
  const haystacks = {
    gateway: gateway.output(),
    api: apiLog.join(''),
    worker: workerLog,
    spans,
    answers: answers.join('\n'),
    database: await dumpRows(),
  };
  // Markers: each haystack holds what this scenario must have put there, from both runs.
  expect(haystacks.gateway).toContain('"logLevel":"trace"');
  expect(haystacks.gateway).toContain(connectionId);
  expect(haystacks.gateway).toMatch(
    /"route":"leak-route"[^\n]*"outcome":"ok"|"outcome":"ok"[^\n]*"route":"leak-route"/,
  );
  expect(haystacks.gateway).toMatch(
    /"route":"leak-route"[^\n]*"outcome":"unavailable"|"outcome":"unavailable"[^\n]*"route":"leak-route"/,
  );
  expect(haystacks.api).toContain('/ai/connections');
  for (const run of [ok, echoed]) {
    expect(haystacks.worker).toContain(run.run_id);
    expect(haystacks.spans).toContain(run.run_id);
  }
  expect(haystacks.answers).toContain(connectionId);
  expect(haystacks.database).toContain(MARKER);
  expect(haystacks.spans).toContain(MARKER);
  expect(haystacks.database).toContain(previous.keyFingerprint);

  // The last four characters of a provider key are shown on purpose, so everything before them
  // is what must never appear.
  const secrets = {
    firstKey: firstKey.slice(0, -4),
    secondKey: secondKey.slice(0, -4),
    rejectedKey: rejectedKey.slice(0, -4),
    runKey,
    adminToken: ADMIN_TOKEN,
    demoToken: TOKEN,
    builtInKey: BUILT_IN_KEY,
    relayKek: RELAY_KEK,
    prismKek: PRISM_KEK,
    gatewayLoginPassword: password,
    ...Object.fromEntries(sessionTokens.map((t, i) => [`session${String(i)}`, t])),
  };
  const found: string[] = [];
  for (const [where, text] of Object.entries(haystacks)) {
    for (const [name, secret] of Object.entries(secrets)) {
      if (formsOf(secret).some((form) => text.includes(form))) found.push(`${name} in ${where}`);
    }
  }
  expect(found).toEqual([]);
}, 180_000);
