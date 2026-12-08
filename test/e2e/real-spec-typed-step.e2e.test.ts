import { readFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import {
  Integration,
  IntegrationOperation,
  Run,
  SimulationEvent,
  TriggerResponse,
} from '@relay/contract';
import { parseManifest, type CorpusEntry } from '../../examples/openapi-corpus/corpus.js';
import { loadPinnedSpec } from '../../examples/openapi-corpus/load.js';
import { LOCK_WAIT_MS } from '../harness/mock-world.js';
import { createTestDatabase, type TestDatabase } from '../harness/test-db.js';
import { spawnWorker, type WorkerProcess } from '../harness/worker-process.js';
import {
  startApiStack,
  STACK_STOP_MS,
  STACK_TOKEN,
  type ApiStack,
} from './support/in-process-stack.js';

// G12 (#81): Stripe's and GitHub's real OpenAPI specs, pinned by commit and SHA-256 in the
// importer corpus, imported on the production profile; then a typed step is built from each
// operation read, simulated, published and run by a worker process against a local vendor. Only
// the servers are pointed at that vendor, after the hash check, so the operations, schemas and
// checks are the vendors' own. The specs come from the corpus cache, or the network once.
const WORKER = '../../apps/worker/src/main.ts';
const AUTH = { authorization: `Bearer ${STACK_TOKEN}` };
const KEK = Buffer.alloc(32, 7).toString('base64');
const STRIPE_KEY = 'stripe-drill-key-0001';
const GITHUB_TOKEN = 'github-drill-token-0001';
// Importing GitHub's 14.5 MB spec takes several seconds on its own.
const SETUP_MS = LOCK_WAIT_MS + 240_000;

const PRODUCTION = {
  RELAY_PROFILE: 'production',
  RELAY_EXT_CATALOG: 'true',
  RELAY_SECRETS: 'true',
  RELAY_SECRETS_KEK: KEK,
  RELAY_CONNECTIONS: 'true',
  RELAY_OPENAPI_IMPORT: 'true',
};

const manifest = parseManifest(
  JSON.parse(
    readFileSync(new URL('../../examples/openapi-corpus/manifest.json', import.meta.url), 'utf8'),
  ),
);
const pinned = (name: string): CorpusEntry => {
  const entry = manifest.find((e) => e.name === name);
  if (entry === undefined) throw new Error(`${name} is not in the corpus manifest`);
  return entry;
};

interface Received {
  readonly method: string;
  readonly path: string;
  readonly key: string | undefined;
  readonly authorization: string | undefined;
  readonly body: unknown;
}

const received: Received[] = [];
/** One issue per Idempotency-Key, as a receiver that dedupes would keep them. */
const issues = new Map<string, number>();
let githubIssue: Readonly<Record<string, unknown>> = {};

let db: TestDatabase | undefined;
let stack: ApiStack | undefined;
let server: Server | undefined;
let vendorUrl = '';
let vendorHostPort = '';
const started: WorkerProcess[] = [];

const parseJson = (text: string): unknown => JSON.parse(text);

function record(value: unknown): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new Error('expected a JSON object');
  }
  return Object.fromEntries(Object.entries(value));
}

const header = (req: IncomingMessage, name: string): string | undefined => {
  const v = req.headers[name];
  return typeof v === 'string' ? v : undefined;
};

function reply(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
}

/** Plays api.stripe.com and api.github.com for the two operations under test. */
function startVendor(): Promise<void> {
  const s = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const path = req.url ?? '';
      const method = req.method ?? '';
      const text = Buffer.concat(chunks).toString('utf8');
      const authorization = header(req, 'authorization');
      const key = header(req, 'idempotency-key');
      received.push({
        method,
        path,
        key,
        authorization,
        body: text === '' ? null : parseJson(text),
      });
      if (method === 'GET' && path.startsWith('/v1/customers/')) {
        if (authorization !== `Bearer ${STRIPE_KEY}`) {
          reply(res, 401, {});
          return;
        }
        const id = decodeURIComponent(path.slice('/v1/customers/'.length).split('?')[0] ?? '');
        // Stripe's customer object with the fields its schema requires, and an email.
        {
          reply(res, 200, {
            id,
            object: 'customer',
            created: 1_765_000_000,
            livemode: false,
            email: 'ana@example.com',
          });
          return;
        }
      }
      if (method === 'POST' && path === '/repos/octo/shop/issues') {
        if (authorization !== `Bearer ${GITHUB_TOKEN}`) {
          reply(res, 401, {});
          return;
        }
        if (key === undefined) {
          reply(res, 400, { message: 'missing Idempotency-Key' });
          return;
        }
        const number = issues.get(key) ?? issues.size + 1;
        issues.set(key, number);
        // GitHub's own example issue from the spec, so the output check meets their real shape.
        {
          reply(res, 201, { ...githubIssue, number });
          return;
        }
      }
      reply(res, 404, { message: 'Not Found' });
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

async function api(method: string, path: string, body?: unknown): Promise<Response> {
  if (stack === undefined) throw new Error('stack not started');
  return fetch(`${stack.url}${path}`, {
    method,
    headers: body === undefined ? AUTH : { ...AUTH, 'content-type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

async function ok(res: Promise<Response>, status: number): Promise<Response> {
  const r = await res;
  expect(r.status, await r.clone().text()).toBe(status);
  return r;
}

/** The vendor's spec as pinned, with only its servers pointed at the local vendor. */
async function localSpec(name: string, base: string): Promise<string> {
  const doc = record(JSON.parse(await loadPinnedSpec(pinned(name))));
  doc['servers'] = [{ url: base }];
  return JSON.stringify(doc);
}

async function importSpec(name: string, spec: string): Promise<Integration> {
  const res = await api('PUT', `/integrations/${name}`, { spec });
  expect([200, 201], await res.clone().text()).toContain(res.status);
  return Integration.parse(await res.json());
}

/** The imported operation for a spec's method and path, read as the builder reads it. */
async function operation(
  integration: Integration | undefined,
  method: string,
  path: string,
): Promise<IntegrationOperation> {
  const id = integration?.operations.find((o) => o.method === method && o.path === path)?.id;
  if (integration === undefined || id === undefined) throw new Error(`no ${method} ${path}`);
  const name = integration.name;
  const res = await ok(
    api('GET', `/integrations/${name}/operations/${encodeURIComponent(id)}`),
    200,
  );
  return IntegrationOperation.parse(await res.json());
}

/** A call_operation node pinned to the read: its integration, version, operation and method. */
function typedStep(
  op: IntegrationOperation,
  connection: string,
  params: Record<string, unknown>,
): Record<string, unknown> {
  return {
    id: 'call',
    type: 'call_operation',
    params: {
      integration: op.integration,
      version: op.version,
      operation: op.id,
      method: op.method.toUpperCase(),
      ...params,
      auth: { Authorization: { $connection: connection } },
    },
    next: null,
  };
}

const definition = (id: string, step: Record<string, unknown>) => ({
  id,
  name: id,
  trigger: { type: 'manual' },
  entry: 'call',
  limits: { max_steps: 5 },
  nodes: [step],
});

async function simulate(body: unknown): Promise<SimulationEvent[]> {
  const res = await ok(api('POST', '/sandbox/simulate', body), 200);
  return (await res.text())
    .trimEnd()
    .split('\n')
    .map((line) => SimulationEvent.parse(JSON.parse(line)));
}

async function publishAndRun(def: { id: string }, input: unknown): Promise<Run> {
  await ok(api('POST', '/workflows', def), 201);
  await ok(api('POST', `/workflows/${def.id}/publish`), 200);
  const res = await ok(api('POST', `/workflows/${def.id}/trigger`, { input }), 202);
  const runId = TriggerResponse.parse(await res.json()).run_id;
  const deadline = Date.now() + 60_000;
  for (;;) {
    const run = Run.parse(await (await api('GET', `/runs/${runId}`)).json());
    if (run.status === 'succeeded' || run.status === 'failed') return run;
    if (Date.now() > deadline) throw new Error(`run ${runId} is still ${run.status}`);
    await new Promise((r) => setTimeout(r, 100));
  }
}

function startWorker(id: string): WorkerProcess {
  if (db === undefined) throw new Error('no database');
  const w = spawnWorker(WORKER, {
    NODE_ENV: 'test',
    LOG_LEVEL: 'info',
    DATABASE_URL: db.url,
    WORKER_ID: id,
    WORKER_LEASE_MS: '4000',
    WORKER_HEARTBEAT_MS: '1000',
    WORKER_POLL_MS: '100',
    AI_MODEL: 'alpha-small',
    AI_API_KEY: 'mock-key',
    ...PRODUCTION,
    RELAY_SSRF_GUARD: 'true',
    RELAY_SSRF_ALLOWLIST: vendorHostPort,
  });
  started.push(w);
  return w;
}

let stripe: Integration | undefined;
let github: Integration | undefined;

beforeAll(async () => {
  db = await createTestDatabase();
  await startVendor();
  stack = await startApiStack({
    databaseUrl: db.url,
    extensionCatalog: true,
    apiEnv: { ...PRODUCTION, RELAY_DEMO_TOKEN_DISABLED: 'false' },
  });
  // GitHub's own example issue: components.examples.issue.value.
  const githubDoc = record(JSON.parse(await loadPinnedSpec(pinned('github'))));
  githubIssue = record(
    record(record(record(githubDoc['components'])['examples'])['issue'])['value'],
  );
  stripe = await importSpec('stripe', await localSpec('stripe', `${vendorUrl}/`));
  github = await importSpec('github', await localSpec('github', vendorUrl));
  for (const [name, token] of [
    ['stripe_key', STRIPE_KEY],
    ['github_token', GITHUB_TOKEN],
  ] as const) {
    await ok(
      api('PUT', `/connections/${name}`, {
        type: 'bearer',
        config: {},
        secrets: { token },
        allowed_origins: [vendorUrl],
      }),
      201,
    );
  }
}, SETUP_MS);

afterEach(async () => {
  await Promise.all(started.splice(0).map((w) => w.kill()));
  received.length = 0;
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
  'real vendor specs to a typed step that runs (G12, REQ-494, REQ-496)',
  { timeout: 120_000 },
  () => {
    it('REQ-496: both pinned specs import with the operation counts the corpus records', () => {
      expect(stripe?.operations).toHaveLength(pinned('stripe').expect.operations);
      expect(github?.operations).toHaveLength(pinned('github').expect.operations);
      expect(stripe?.servers).toEqual([`${vendorUrl}/`]);
    });

    it("REQ-494: Stripe's GET customer is built from its read, simulated, then run with its bearer connection", async () => {
      const op = await operation(stripe, 'get', '/v1/customers/{customer}');
      expect(op).toMatchObject({ method: 'get', path: '/v1/customers/{customer}' });
      // The read says what the step needs: the customer path parameter, and expand as a list.
      expect(op.params_schema).toMatchObject({
        properties: { path: { required: ['customer'] } },
      });
      const step = typedStep(op, 'stripe_key', {
        path: { customer: '{{trigger.body.customer}}' },
        query: { expand: ['subscriptions'] },
      });
      const def = definition('wf_real_stripe', step);

      const events = await simulate({
        definition: def,
        trigger: { body: { customer: 'cus_Q1' } },
        http: {
          call: {
            status: 200,
            body: { id: 'cus_Q1', object: 'customer', created: 1, livemode: false },
          },
        },
      });
      expect(events[0]).toMatchObject({
        node_type: 'call_operation',
        status: 'succeeded',
        sent: [
          {
            method: 'GET',
            url: `${vendorUrl}/v1/customers/cus_Q1?expand=subscriptions`,
            headers: { authorization: '[connection stripe_key]' },
          },
        ],
      });
      expect(events.at(-1)).toMatchObject({ type: 'end', status: 'succeeded' });
      // A simulation sends nothing.
      expect(received).toEqual([]);

      startWorker('real-stripe');
      const run = await publishAndRun(def, { customer: 'cus_Q1' });
      expect(run.status, JSON.stringify(run.steps)).toBe('succeeded');
      expect(run.steps[0]).toMatchObject({
        type: 'call_operation',
        status: 'succeeded',
        output: {
          status: 200,
          body: { id: 'cus_Q1', object: 'customer', email: 'ana@example.com' },
        },
      });
      expect(received).toEqual([
        {
          method: 'GET',
          path: '/v1/customers/cus_Q1?expand=subscriptions',
          // A read sends no key (D-004).
          key: undefined,
          authorization: `Bearer ${STRIPE_KEY}`,
          body: null,
        },
      ]);
    });

    it("REQ-494: GitHub's create issue is checked against its spec before sending, then runs once with its key", async () => {
      const op = await operation(github, 'post', '/repos/{owner}/{repo}/issues');
      expect(op).toMatchObject({ method: 'post', path: '/repos/{owner}/{repo}/issues' });
      const step = typedStep(op, 'github_token', {
        path: { owner: 'octo', repo: 'shop' },
        body: { title: '{{trigger.body.title}}', labels: ['refund'] },
      });
      const def = definition('wf_real_github', step);

      // GitHub's schema requires a title: a body without one fails before anything would be sent.
      const refused = await simulate({
        definition: definition(
          'wf_real_github',
          typedStep(op, 'github_token', {
            path: { owner: 'octo', repo: 'shop' },
            body: { labels: ['refund'] },
          }),
        ),
        trigger: { body: {} },
      });
      expect(refused[0]).toMatchObject({
        status: 'failed',
        error: { code: 'invalid_params' },
        sent: [],
      });

      const events = await simulate({
        definition: def,
        trigger: { body: { title: 'Refund ord_77 twice?' } },
        http: { call: { status: 201, body: githubIssue } },
      });
      expect(events[0]).toMatchObject({
        status: 'succeeded',
        output: { status: 201, body: { title: githubIssue['title'] } },
        sent: [
          {
            method: 'POST',
            url: `${vendorUrl}/repos/octo/shop/issues`,
            body: { title: 'Refund ord_77 twice?', labels: ['refund'] },
          },
        ],
      });
      expect(received).toEqual([]);

      startWorker('real-github');
      const run = await publishAndRun(def, { title: 'Refund ord_77 twice?' });
      expect(run.status, JSON.stringify(run.steps)).toBe('succeeded');
      expect(run.steps[0]).toMatchObject({
        status: 'succeeded',
        output: { status: 201, body: { number: 1, title: githubIssue['title'] } },
      });
      expect(received).toEqual([
        {
          method: 'POST',
          path: '/repos/octo/shop/issues',
          key: `${run.run_id}:1`,
          authorization: `Bearer ${GITHUB_TOKEN}`,
          body: { title: 'Refund ord_77 twice?', labels: ['refund'] },
        },
      ]);
      expect(issues.size).toBe(1);
    });
  },
);
