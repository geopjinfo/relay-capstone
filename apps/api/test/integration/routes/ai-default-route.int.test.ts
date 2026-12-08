import { randomUUID } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AiDefaultRoute, API_KEY_SCOPES, ErrorBody, type WorkspaceRole } from '@relay/contract';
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

// REQ-416 part four, D-1642: the workspace default route the builder starts new AI steps on. The
// gateway here is a stand-in that lists the workspace's routes.

const ADMIN_TOKEN = `prism-admin-${'x'.repeat(32)}`;
const JSON_TYPE = { 'content-type': 'application/json' };
const errorOf = (body: string) => ErrorBody.parse(JSON.parse(body)).error;

/** A stand-in for the gateway's admin API: records each call and answers with `reply`. */
interface FakeGateway {
  readonly url: string;
  readonly calls: {
    url: string;
    method: string;
    authorization: string | undefined;
    body: string;
  }[];
  reply: (req: IncomingMessage, res: ServerResponse) => void;
  close(): Promise<void>;
}

const json = (res: ServerResponse, status: number, body: unknown): void => {
  res.writeHead(status, JSON_TYPE).end(JSON.stringify(body));
};

async function fakeGateway(): Promise<FakeGateway> {
  const fake: Omit<FakeGateway, 'url' | 'close'> = {
    calls: [],
    reply: (_req, res) => {
      json(res, 500, {});
    },
  };
  const server: Server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      fake.calls.push({
        url: req.url ?? '',
        method: req.method ?? '',
        authorization: req.headers.authorization,
        body: Buffer.concat(chunks).toString(),
      });
      fake.reply(req, res);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  if (addr === null || typeof addr === 'string') throw new Error('fake gateway did not bind');
  const { port } = addr;
  return Object.assign(fake, {
    url: `http://127.0.0.1:${String(port)}`,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => {
          resolve();
        });
      }),
  });
}

const userUow = (h: ApiHarness) =>
  createUnitOfWork(h.db, (ex) => ({
    users: createUserRepository(ex),
    access: createAccessRepository(ex, DEFAULT_SCOPE),
    audit: createAuditRepository(ex),
  }));

/** A signed-in person with `role`, given a session row directly (login is REQ-211's test). */
async function member(h: ApiHarness, role: WorkspaceRole): Promise<Record<string, string>> {
  const made = await createUserAdminService({
    uow: userUow(h),
    hasher: {
      hash: () => Promise.reject(new Error('unused')),
      verify: () => Promise.resolve(false),
    },
  }).createSsoOnly({
    email: `default-route-${randomUUID()}@example.com`,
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

const ROUTES = [
  { alias: 'smart', version: 2, steps: [], retired: false, createdAt: '2026-12-08T00:00:00.000Z' },
  { alias: 'old', version: 1, steps: [], retired: true, createdAt: '2026-12-08T00:00:00.000Z' },
];

describe('workspace default route API (REQ-416 part four)', () => {
  let h: ApiHarness;
  let off: ApiHarness;
  let noGateway: ApiHarness;
  let gw: FakeGateway;
  let admin: Record<string, string>;
  let viewer: Record<string, string>;
  beforeAll(async () => {
    gw = await fakeGateway();
    gw.reply = (_req, res) => {
      json(res, 200, ROUTES);
    };
    const env = {
      RELAY_PROFILE: 'production',
      RELAY_LOCAL_LOGIN: 'true',
      RELAY_AI_GATEWAY: 'true',
      AI_GATEWAY_ADMIN_URL: gw.url,
      AI_GATEWAY_ADMIN_TOKEN: ADMIN_TOKEN,
      AI_GATEWAY_TIMEOUT_MS: '500',
    };
    const { RELAY_PROFILE, RELAY_LOCAL_LOGIN } = env;
    [h, off, noGateway] = await Promise.all([
      startApi({ env: { ...env, RELAY_PROVIDER_CONNECTIONS: 'true' } }),
      startApi({ env }),
      startApi({ env: { RELAY_PROFILE, RELAY_LOCAL_LOGIN } }),
    ]);
    admin = await member(h, 'admin');
    viewer = await member(h, 'viewer');
  });
  afterAll(async () => {
    await Promise.all([h.close(), off.close(), noGateway.close()]);
    await gw.close();
  });

  const put = (headers: Record<string, string>, body: unknown) =>
    h.app.inject({
      method: 'PUT',
      url: '/ai/default-route',
      headers: { ...headers, ...JSON_TYPE },
      payload: JSON.stringify(body),
    });

  it('REQ-416: a member reads none, an admin sets a live route, and it is audited', async () => {
    const first = await h.app.inject({ url: '/ai/default-route', headers: viewer });
    expect(first.statusCode, first.body).toBe(200);
    expect(AiDefaultRoute.parse(first.json())).toEqual({ route: null, version: 0 });
    const set = await put(admin, { route: 'smart', version: 0 });
    expect(set.statusCode, set.body).toBe(200);
    expect(AiDefaultRoute.parse(set.json())).toEqual({ route: 'smart', version: 1 });
    expect(gw.calls.at(-1)).toMatchObject({
      method: 'GET',
      url: `/admin/workspaces/${DEFAULT_WORKSPACE_ID}/routes`,
    });
    const read = await h.app.inject({ url: '/ai/default-route', headers: viewer });
    expect(AiDefaultRoute.parse(read.json())).toEqual({ route: 'smart', version: 1 });
    const audit = await h.tdb.pool.query<{ action: string; summary: unknown }>(
      `SELECT action, summary FROM audit_events WHERE action = 'ai_default_route_changed'`,
    );
    expect(audit.rows).toEqual([
      { action: 'ai_default_route_changed', summary: { before: null, after: 'smart' } },
    ]);
  });

  it('REQ-416: a viewer cannot change it, a retired or unknown route is 400, and a stale version is 409', async () => {
    expect((await put(viewer, { route: null, version: 1 })).statusCode).toBe(403);
    for (const route of ['old', 'ghost']) {
      const res = await put(admin, { route, version: 1 });
      expect(res.statusCode).toBe(400);
      expect(errorOf(res.body)).toMatchObject({
        code: 'invalid_request',
        details: [{ path: 'body.route' }],
      });
    }
    const stale = await put(admin, { route: null, version: 0 });
    expect(stale.statusCode).toBe(409);
    expect(errorOf(stale.body).code).toBe('revision_conflict');
    const bad = await put(admin, { route: 'Not A Name', version: 1 });
    expect(bad.statusCode).toBe(400);
  });

  it('REQ-416: without provider connections, or with an API key, the routes are not served', async () => {
    // Provider connections need the gateway, so the gateway-off harness has both flags off.
    for (const harness of [off, noGateway]) {
      expect(
        (await harness.app.inject({ url: '/ai/default-route', headers: admin })).statusCode,
      ).toBe(404);
      const putOff = await harness.app.inject({
        method: 'PUT',
        url: '/ai/default-route',
        headers: { ...admin, ...JSON_TYPE },
        payload: JSON.stringify({ route: null, version: 0 }),
      });
      expect(putOff.statusCode).toBe(404);
    }
    const minted = mintApiKey('test');
    await createApiKeyRepository(h.db, DEFAULT_SCOPE).create({
      id: 'key_route0001',
      name: 'all scopes',
      prefix: minted.prefix,
      secretSha256: minted.secretSha256,
      scopes: [...API_KEY_SCOPES],
      createdByUserId: null,
      expiresAt: null,
    });
    const key = { authorization: `Bearer ${minted.key}` };
    expect((await h.app.inject({ url: '/ai/default-route', headers: key })).statusCode).toBe(403);
    expect((await put(key, { route: null, version: 1 })).statusCode).toBe(403);
  });
});
