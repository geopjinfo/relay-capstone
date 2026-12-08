import { randomUUID } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ErrorBody, EvalRun, EvalRunDetail, type WorkspaceRole } from '@relay/contract';
import {
  createAccessRepository,
  createApiKeyRepository,
  createAuditRepository,
  createSessionRepository,
  createUnitOfWork,
  createUserRepository,
  DEFAULT_ORG_ID,
  DEFAULT_SCOPE,
  DEFAULT_WORKSPACE_ID,
} from '@relay/db';
import { mintApiKey } from '../../../src/lib/api-key.js';
import { hashSessionToken, mintSessionToken } from '../../../src/lib/session-token.js';
import { createUserAdminService } from '../../../src/services/user-admin-service.js';
import { startApi, type ApiHarness } from '../../support/api-harness.js';

// REQ-500 part three, D-1678: an eval run started on a route of the workspace's gateway. The
// api checks the route is live, and a picked version exists, before it queues anything. The
// gateway here is a stand-in for its admin API's route list and history.

const ADMIN_TOKEN = `prism-admin-${'x'.repeat(32)}`;
const JSON_TYPE = { 'content-type': 'application/json' };
const errorOf = (body: string) => ErrorBody.parse(JSON.parse(body)).error;
const AT = '2026-12-08T00:00:00.000Z';
const STEP = {
  connectionId: '0b9f3c56-1d2e-4f6a-8b7c-9d0e1f2a3b4c',
  model: 'gpt-6-luna',
  timeoutMs: 30_000,
  fallback: false,
};
const LIST = [
  { alias: 'triage', version: 3, steps: [STEP], retired: false, createdAt: AT },
  { alias: 'gone', version: 2, steps: [], retired: true, createdAt: AT },
];
const HISTORY = {
  alias: 'triage',
  versions: [
    { alias: 'triage', version: 3, steps: [STEP], retired: false, createdAt: AT },
    { alias: 'triage', version: 2, steps: [], retired: true, createdAt: AT },
    { alias: 'triage', version: 1, steps: [STEP], retired: false, createdAt: AT },
  ],
};

interface FakeGateway {
  readonly url: string;
  readonly calls: { url: string; method: string }[];
  down: boolean;
  close(): Promise<void>;
}

const json = (res: ServerResponse, status: number, body: unknown): void => {
  res.writeHead(status, JSON_TYPE).end(JSON.stringify(body));
};

async function fakeGateway(): Promise<FakeGateway> {
  const fake: Omit<FakeGateway, 'url' | 'close'> = { calls: [], down: false };
  const reply = (req: IncomingMessage, res: ServerResponse): void => {
    if (fake.down) {
      json(res, 503, {});
      return;
    }
    const base = `/admin/workspaces/${DEFAULT_WORKSPACE_ID}/routes`;
    if (req.url === base) json(res, 200, LIST);
    else if (req.url === `${base}/triage`) json(res, 200, HISTORY);
    else json(res, 404, { error: { code: 'not_found', message: 'no such route' } });
  };
  const server: Server = createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      fake.calls.push({ url: req.url ?? '', method: req.method ?? '' });
      reply(req, res);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  if (addr === null || typeof addr === 'string') throw new Error('fake gateway did not bind');
  return Object.assign(fake, {
    url: `http://127.0.0.1:${String(addr.port)}`,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => {
          resolve();
        });
      }),
  });
}

/** A signed-in person with `role`, given a session row directly (login is REQ-211's test). */
async function member(h: ApiHarness, role: WorkspaceRole): Promise<Record<string, string>> {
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
    email: `eval-routes-${randomUUID()}@example.com`,
    displayName: null,
    orgId: DEFAULT_ORG_ID,
    orgRole: 'member',
    workspaceId: DEFAULT_WORKSPACE_ID,
    workspaceRole: role,
  });
  if (!made.ok) throw new Error(made.error.message);
  const minted = mintSessionToken();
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

const SUITE = {
  expectedVersion: 0,
  prompt: 'Classify {{trigger.body.s}}',
  output_schema: {
    type: 'object',
    properties: { category: { type: 'string', enum: ['billing', 'bug'] } },
  },
  model: 'gpt-6-luna',
  cases: [{ id: 'refund', input: { s: 'Refund' }, expected: { category: 'billing' } }],
};

describe('eval runs on a route (REQ-500 part three)', () => {
  let h: ApiHarness;
  let noRoutes: ApiHarness;
  let noGateway: ApiHarness;
  let gw: FakeGateway;
  let editor: Record<string, string>;

  const post = (harness: ApiHarness, url: string, payload: object, headers = editor) =>
    harness.app.inject({ method: 'POST', url, headers, payload });
  const startRun = (payload: object, harness = h, headers = editor) =>
    post(harness, '/ai/eval-suites/triage/runs', payload, headers);
  const cancelAll = async () => {
    await h.tdb.pool.query(
      `UPDATE eval_runs SET state = 'cancelled', finished_at = now(), lease_owner = NULL,
              lease_expires_at = NULL WHERE state IN ('queued', 'running')`,
    );
  };

  beforeAll(async () => {
    gw = await fakeGateway();
    const env = {
      RELAY_PROFILE: 'production',
      RELAY_LOCAL_LOGIN: 'true',
      RELAY_EVAL_SUITES: 'true',
      RELAY_AI_GATEWAY: 'true',
      AI_GATEWAY_ADMIN_URL: gw.url,
      AI_GATEWAY_ADMIN_TOKEN: ADMIN_TOKEN,
      AI_GATEWAY_TIMEOUT_MS: '500',
    };
    const { RELAY_PROFILE, RELAY_LOCAL_LOGIN, RELAY_EVAL_SUITES } = env;
    [h, noRoutes, noGateway] = await Promise.all([
      startApi({ env: { ...env, RELAY_PROVIDER_CONNECTIONS: 'true' } }),
      startApi({ env }),
      startApi({ env: { RELAY_PROFILE, RELAY_LOCAL_LOGIN, RELAY_EVAL_SUITES } }),
    ]);
    editor = await member(h, 'editor');
    for (const harness of [h, noRoutes, noGateway]) {
      const headers = harness === h ? editor : await member(harness, 'editor');
      const saved = await post(harness, '/ai/eval-suites/triage', SUITE, headers);
      expect(saved.statusCode, saved.body).toBe(201);
    }
  });
  afterAll(async () => {
    await Promise.all([h.close(), noRoutes.close(), noGateway.close()]);
    await gw.close();
  });

  it('REQ-500: a run on a live route is queued with no model, unpinned, and audited with its route', async () => {
    const res = await startRun({ route: 'triage' });
    expect(res.statusCode, res.body).toBe(202);
    const run = EvalRun.parse(res.json());
    expect(run).toMatchObject({ route: 'triage', route_version: null, model: null });
    expect(gw.calls.at(-1)).toEqual({
      method: 'GET',
      url: `/admin/workspaces/${DEFAULT_WORKSPACE_ID}/routes`,
    });
    const read = await h.app.inject({ url: `/ai/eval-runs/${run.id}`, headers: editor });
    expect(EvalRunDetail.parse(read.json())).toMatchObject({
      route: 'triage',
      route_version: null,
    });
    const audit = await h.tdb.pool.query<{ summary: unknown }>(
      `SELECT summary FROM audit_events WHERE action = 'eval_run_started' AND target_id = $1`,
      [run.id],
    );
    expect(audit.rows).toEqual([
      {
        summary: {
          suite: 'triage',
          version: 1,
          run_id: run.id,
          route: 'triage',
          route_version: null,
        },
      },
    ]);
    // Without a route the run keeps the suite's model, as before.
    await cancelAll();
    const plain = EvalRun.parse((await startRun({})).json());
    expect(plain).toMatchObject({ route: null, route_version: null, model: 'gpt-6-luna' });
    await cancelAll();
  });

  it('REQ-500: a run may pick one of the route’s versions, but not one it lacks or its retirement', async () => {
    const res = await startRun({ route: 'triage', route_version: 1 });
    expect(res.statusCode, res.body).toBe(202);
    expect(EvalRun.parse(res.json())).toMatchObject({ route: 'triage', route_version: 1 });
    expect(gw.calls.at(-1)).toEqual({
      method: 'GET',
      url: `/admin/workspaces/${DEFAULT_WORKSPACE_ID}/routes/triage`,
    });
    await cancelAll();
    for (const version of [2, 4]) {
      const refused = await startRun({ route: 'triage', route_version: version });
      expect(refused.statusCode, refused.body).toBe(400);
      expect(errorOf(refused.body)).toMatchObject({
        code: 'invalid_request',
        details: [{ path: 'body.route_version' }],
      });
    }
  });

  it('REQ-500: a retired or unknown route, or a version with no route, is 400 and queues nothing', async () => {
    const before = await h.tdb.pool.query('SELECT id FROM eval_runs');
    for (const route of ['gone', 'ghost']) {
      const res = await startRun({ route });
      expect(res.statusCode, res.body).toBe(400);
      expect(errorOf(res.body)).toMatchObject({
        code: 'invalid_request',
        details: [{ path: 'body.route' }],
      });
    }
    const versionOnly = await startRun({ route_version: 3 });
    expect(versionOnly.statusCode).toBe(400);
    expect(errorOf(versionOnly.body)).toMatchObject({ details: [{ path: 'body.route_version' }] });
    // Outside the gateway's alias rule, or past its version range: refused by the schema.
    expect((await startRun({ route: 'Not/A Route' })).statusCode).toBe(400);
    expect((await startRun({ route: 'triage', route_version: 10_000 })).statusCode).toBe(400);
    const after = await h.tdb.pool.query('SELECT id FROM eval_runs');
    expect(after.rowCount).toBe(before.rowCount);
  });

  it('REQ-500: an unreachable gateway is a 500 and queues nothing', async () => {
    gw.down = true;
    try {
      const res = await startRun({ route: 'triage' });
      expect(res.statusCode).toBe(500);
      expect(errorOf(res.body).code).toBe('internal_error');
    } finally {
      gw.down = false;
    }
    const queued = await h.tdb.pool.query(
      `SELECT id FROM eval_runs WHERE state IN ('queued', 'running')`,
    );
    expect(queued.rowCount).toBe(0);
  });

  it('REQ-500: without the gateway or provider connections a route is refused, and an API key may start one', async () => {
    for (const harness of [noRoutes, noGateway]) {
      const other = await member(harness, 'editor');
      const res = await startRun({ route: 'triage' }, harness, other);
      expect(res.statusCode, res.body).toBe(400);
      expect(errorOf(res.body)).toMatchObject({ details: [{ path: 'body.route' }] });
    }

    const minted = mintApiKey('test');
    await createApiKeyRepository(h.db, DEFAULT_SCOPE).create({
      id: 'key_evalroute1',
      name: 'evals',
      prefix: minted.prefix,
      secretSha256: minted.secretSha256,
      scopes: ['workflows:read', 'workflows:write'],
      createdByUserId: null,
      expiresAt: null,
    });
    const keyed = await startRun({ route: 'triage' }, h, {
      authorization: `Bearer ${minted.key}`,
    });
    expect(keyed.statusCode, keyed.body).toBe(202);
    expect(EvalRun.parse(keyed.json())).toMatchObject({ route: 'triage' });
    await cancelAll();
  });
});
