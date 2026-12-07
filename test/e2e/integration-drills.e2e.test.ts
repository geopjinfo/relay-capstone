import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { Run, TriggerResponse } from '@relay/contract';
import { LOCK_WAIT_MS } from '../harness/mock-world.js';
import { createTestDatabase, type TestDatabase } from '../harness/test-db.js';
import { isMsg, spawnWorker, type WorkerProcess } from '../harness/worker-process.js';
import {
  startApiStack,
  STACK_STOP_MS,
  STACK_TOKEN,
  type ApiStack,
} from './support/in-process-stack.js';

// REQ-477 part two: the G10 drills on the production profile. The api runs in this process with
// no worker of its own; workers are real processes, so a kill is a real SIGKILL. One local server
// plays every vendor: Resend's /emails, an API behind a bearer connection, and an OAuth2 token
// endpoint with the API behind it. The two receivers dedupe on Idempotency-Key, as Resend does.
const PRODUCT_WORKER = '../../apps/worker/src/main.ts';
const CRASH_WORKER = './crash-after-call-worker.ts';
const AUTH = { authorization: `Bearer ${STACK_TOKEN}` };
const KEK = Buffer.alloc(32, 6).toString('base64');
const RESEND_KEY = 're_drill_key_0001';
const SHOP_TOKEN = 'shop-bearer-token-0001';
const ACCESS_TOKEN = 'oauth-access-token-0001';
const LEASE_MS = 4_000;
const DRILL_TIMEOUT_MS = 120_000;

const PRODUCTION = {
  RELAY_PROFILE: 'production',
  RELAY_EXT_CATALOG: 'true',
  RELAY_SECRETS: 'true',
  RELAY_SECRETS_KEK: KEK,
  RELAY_CONNECTIONS: 'true',
};

interface Received {
  readonly path: string;
  readonly key: string | undefined;
  readonly authorization: string | undefined;
}

/** Everything the vendors saw, reset per test. */
const vendor = {
  requests: new Array<Received>(),
  /** Effects that took place: one per first-seen Idempotency-Key on a receiver. */
  effects: new Map<string, string>(),
  tokenCalls: 0,
  /** When the token endpoint may answer; the race test holds it until both workers are in. */
  tokenGate: (): Promise<void> => Promise.resolve(),
  reset() {
    this.requests.length = 0;
    this.effects.clear();
    this.tokenCalls = 0;
    this.tokenGate = () => Promise.resolve();
  },
};

let db: TestDatabase | undefined;
let stack: ApiStack | undefined;
let server: Server | undefined;
let vendorUrl = '';
let vendorHostPort = '';
const started: WorkerProcess[] = [];

const header = (req: IncomingMessage, name: string): string | undefined => {
  const v = req.headers[name];
  return typeof v === 'string' ? v : undefined;
};

function reply(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
}

/** A receiver that acts once per key and answers a repeat with the first answer. */
function once(path: string, key: string, makeId: () => string): unknown {
  const id = vendor.effects.get(`${path}:${key}`) ?? makeId();
  vendor.effects.set(`${path}:${key}`, id);
  return { id };
}

function startVendor(): Promise<void> {
  const s = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const path = req.url ?? '';
      const key = header(req, 'idempotency-key');
      const authorization = header(req, 'authorization');
      vendor.requests.push({ path, key, authorization });
      const fresh = () => `id_${String(vendor.effects.size + 1)}`;
      if (path === '/oauth/token') {
        vendor.tokenCalls += 1;
        void vendor.tokenGate().then(() => {
          reply(res, 200, { access_token: ACCESS_TOKEN, token_type: 'Bearer', expires_in: 3600 });
        });
        return;
      }
      const expected =
        path === '/emails'
          ? `Bearer ${RESEND_KEY}`
          : path === '/orders'
            ? `Bearer ${SHOP_TOKEN}`
            : path === '/ledger'
              ? `Bearer ${ACCESS_TOKEN}`
              : null;
      if (expected === null) reply(res, 404, { error: 'not found' });
      else if (authorization !== expected) reply(res, 401, { error: 'unauthorized' });
      else if (key === undefined) reply(res, 400, { error: 'missing Idempotency-Key' });
      else reply(res, 200, once(path, key, fresh));
    });
  });
  return new Promise((resolve) => {
    s.listen(0, '127.0.0.1', () => {
      const address = s.address();
      const port = typeof address === 'object' && address !== null ? address.port : 0;
      server = s;
      vendorHostPort = `127.0.0.1:${String(port)}`;
      vendorUrl = `http://${vendorHostPort}`;
      resolve();
    });
  });
}

function workerEnv(id: string): Record<string, string> {
  if (db === undefined) throw new Error('no database');
  return {
    NODE_ENV: 'test',
    LOG_LEVEL: 'info',
    DATABASE_URL: db.url,
    WORKER_ID: id,
    WORKER_LEASE_MS: String(LEASE_MS),
    WORKER_HEARTBEAT_MS: '1000',
    WORKER_POLL_MS: '100',
    AI_MODEL: 'alpha-small',
    AI_API_KEY: 'mock-key',
    ...PRODUCTION,
    RELAY_SSRF_GUARD: 'true',
    RELAY_SSRF_ALLOWLIST: vendorHostPort,
    RELAY_EMAIL_TRANSPORT: 'resend',
    RELAY_RESEND_URL: vendorUrl,
    RELAY_EMAIL_FROM: 'Shop <orders@shop.test>',
  };
}

function start(entry: string, id: string, args: readonly string[] = []): WorkerProcess {
  const w = spawnWorker(entry, workerEnv(id), args);
  started.push(w);
  return w;
}

async function api(method: string, path: string, body?: unknown): Promise<Response> {
  if (stack === undefined) throw new Error('stack not started');
  return fetch(`${stack.url}${path}`, {
    method,
    headers: body === undefined ? AUTH : { ...AUTH, 'content-type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

async function ok(res: Promise<Response>, status: number): Promise<void> {
  const r = await res;
  expect(r.status, await r.clone().text()).toBe(status);
}

async function publish(id: string, node: Record<string, unknown>): Promise<void> {
  await ok(
    api('POST', '/workflows', {
      id,
      name: id,
      trigger: { type: 'manual' },
      entry: 'act',
      limits: { max_steps: 5 },
      nodes: [{ id: 'act', ...node, next: null }],
    }),
    201,
  );
  await ok(api('POST', `/workflows/${id}/publish`), 200);
}

async function trigger(workflowId: string): Promise<string> {
  const res = await api('POST', `/workflows/${workflowId}/trigger`, { input: {} });
  expect(res.status, await res.clone().text()).toBe(202);
  return TriggerResponse.parse(await res.json()).run_id;
}

async function waitForRun(runId: string, timeoutMs = 60_000): Promise<Run> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const run = Run.parse(await (await api('GET', `/runs/${runId}`)).json());
    if (run.status === 'succeeded' || run.status === 'failed') return run;
    if (Date.now() > deadline) throw new Error(`run ${runId} is still ${run.status}`);
    await new Promise((r) => setTimeout(r, 100));
  }
}

beforeAll(async () => {
  db = await createTestDatabase();
  await startVendor();
  stack = await startApiStack({
    databaseUrl: db.url,
    extensionCatalog: true,
    apiEnv: { ...PRODUCTION, RELAY_DEMO_TOKEN_DISABLED: 'false' },
  });
  await ok(api('PUT', '/secrets/resend_key', { value: RESEND_KEY }), 201);
  await ok(
    api('PUT', '/connections/shop_api', {
      type: 'bearer',
      config: {},
      secrets: { token: SHOP_TOKEN },
      allowed_origins: [vendorUrl],
    }),
    201,
  );
  await ok(
    api('PUT', '/connections/ledger_oauth', {
      type: 'oauth2_client_credentials',
      config: { token_url: `${vendorUrl}/oauth/token`, client_id: 'relay-drill' },
      secrets: { client_secret: 'drill-client-secret' },
      allowed_origins: [vendorUrl],
    }),
    201,
  );
  await publish('wf_drill_email', {
    type: 'send_email',
    params: {
      to: 'ana@example.com',
      subject: 'Your refund',
      text: 'It is on its way.',
      credential: { $secret: 'resend_key' },
    },
  });
  await publish('wf_drill_http', {
    type: 'http_request',
    params: {
      method: 'POST',
      url: `${vendorUrl}/orders`,
      headers: { Authorization: { $connection: 'shop_api' } },
      body: { order: 'ord_77', action: 'refund' },
    },
  });
  await publish('wf_drill_oauth', {
    type: 'http_request',
    params: {
      method: 'POST',
      url: `${vendorUrl}/ledger`,
      headers: { Authorization: { $connection: 'ledger_oauth' } },
      body: { entry: 'refund' },
    },
  });
}, LOCK_WAIT_MS + 60_000);

beforeEach(async () => {
  // A run an earlier failed test left open would be claimed here and blur this test's counts.
  await db?.pool.query(
    `UPDATE jobs SET state = 'done', lease_owner = NULL, lease_expires_at = NULL`,
  );
});
afterEach(async () => {
  await Promise.all(started.splice(0).map((w) => w.kill()));
  vendor.reset();
});

afterAll(async () => {
  try {
    await new Promise<void>((done) => {
      if (server === undefined) done();
      else
        server.close(() => {
          done();
        });
    });
    await stack?.stop();
  } finally {
    await db?.drop();
  }
}, STACK_STOP_MS + 20_000);

describe(
  'integration drills on the production profile (REQ-477)',
  { timeout: DRILL_TIMEOUT_MS },
  () => {
    it.each([
      {
        what: 'Resend accepted a send_email',
        workflow: 'wf_drill_email',
        path: '/emails',
        credential: `Bearer ${RESEND_KEY}`,
      },
      {
        what: 'an authenticated http_request landed',
        workflow: 'wf_drill_http',
        path: '/orders',
        credential: `Bearer ${SHOP_TOKEN}`,
      },
    ])(
      'REQ-477: a worker killed with SIGKILL right after $what is replaced, and the receiver sees one effect',
      async ({ workflow, path, credential }) => {
        const runId = await trigger(workflow);
        const crash = start(CRASH_WORKER, `drill-crash-${workflow}`, ['1']);
        const landed = await crash.waitFor(isMsg('crashing after call'), 60_000);
        expect(landed).toMatchObject({ call: 1, key: `${runId}:1` });
        expect(await crash.ended()).toEqual({ code: null, signal: 'SIGKILL' });

        const next = start(PRODUCT_WORKER, `drill-resume-${workflow}`);
        await next.waitFor(isMsg('run claimed', { run_id: runId, reclaimed: true }), 30_000);
        expect((await waitForRun(runId)).status).toBe('succeeded');

        const sent = vendor.requests.filter((r) => r.path === path);
        // Sent twice with one key and the credential both times; done once.
        expect(sent.map((r) => r.key)).toEqual([`${runId}:1`, `${runId}:1`]);
        expect(new Set(sent.map((r) => r.authorization))).toEqual(new Set([credential]));
        expect([...vendor.effects.keys()]).toEqual([`${path}:${runId}:1`]);
      },
    );

    it('REQ-477: two worker processes needing the same OAuth2 token at once make one token call', async () => {
      const a = start(PRODUCT_WORKER, 'drill-token-a');
      const b = start(PRODUCT_WORKER, 'drill-token-b');
      // Both polling before any run exists, so neither can take all six while the other boots.
      await Promise.all([a, b].map((w) => w.waitFor(isMsg('worker profile and flags'), 30_000)));
      // The token answer waits until both workers hold a run, so the second asks while the first
      // call is still out: it must wait on the refresh lease, or it would make a second call.
      let answeredAt = 0;
      vendor.tokenGate = async () => {
        const until = Date.now() + 3_000;
        while (Date.now() < until && ![a, b].every((w) => w.lines.some(isMsg('run claimed')))) {
          await new Promise((r) => setTimeout(r, 25));
        }
        // Room for the second worker to go from its claim to the token read on a slow box; the
        // hold stays under the 5 s HTTP_TIMEOUT_MS the first worker's token call has.
        await new Promise((r) => setTimeout(r, 1_200));
        answeredAt = Date.now();
      };
      const runs = await Promise.all(Array.from({ length: 6 }, () => trigger('wf_drill_oauth')));
      const ended = await Promise.all(runs.map((id) => waitForRun(id)));
      expect(ended.map((r) => r.status)).toEqual(runs.map(() => 'succeeded'));
      // Both claimed a run before the one token answer went out.
      for (const w of [a, b]) {
        const claimed = await w.waitFor(isMsg('run claimed'));
        const at = claimed['time'];
        expect(typeof at === 'string' ? Date.parse(at) : NaN).toBeLessThan(answeredAt);
      }
      expect(vendor.tokenCalls).toBe(1);
      const ledger = vendor.requests.filter((r) => r.path === '/ledger');
      expect(ledger).toHaveLength(6);
      expect(ledger.every((r) => r.authorization === `Bearer ${ACCESS_TOKEN}`)).toBe(true);
    });
  },
);
