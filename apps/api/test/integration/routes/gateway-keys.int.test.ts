import { randomBytes, randomUUID } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { setTimeout as sleep } from 'node:timers/promises';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  ErrorBody,
  GatewayKey,
  GatewayKeyList,
  MintedGatewayKey,
  type WorkspaceRole,
} from '@relay/contract';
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
import { hashSessionToken, mintSessionToken } from '../../../src/lib/session-token.js';
import { createUserAdminService } from '../../../src/services/user-admin-service.js';
import { startApi, type ApiHarness } from '../../support/api-harness.js';

// REQ-423 part two, D-1616: an admin mints and revokes gateway keys through the api, which
// audits each change; the gateway here is a stand-in that records each call.

const ADMIN_TOKEN = `prism-admin-${'y'.repeat(32)}`;
const JSON_TYPE = { 'content-type': 'application/json' };
const errorOf = (body: string) => ErrorBody.parse(JSON.parse(body)).error;
const KEY_ID = `ext_${randomUUID()}`;
const INPUT = {
  label: 'Support bot',
  routes: ['openai-main/gpt-6-luna'],
  rpm_limit: 60,
  monthly_budget_micros: '5000000',
};
const view = (revokedAt: string | null) => ({
  id: KEY_ID,
  label: 'Support bot',
  routes: ['openai-main/gpt-6-luna'],
  rpm_limit: 60,
  monthly_budget_micros: '5000000',
  spent_this_month_micros: '1200',
  created_at: '2026-12-08T10:00:00.000Z',
  revoked_at: revokedAt,
});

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

const userUow = (h: ApiHarness) =>
  createUnitOfWork(h.db, (ex) => ({
    users: createUserRepository(ex),
    access: createAccessRepository(ex, DEFAULT_SCOPE),
    audit: createAuditRepository(ex),
  }));

async function member(h: ApiHarness, role: WorkspaceRole): Promise<Record<string, string>> {
  const made = await createUserAdminService({
    uow: userUow(h),
    hasher: {
      hash: () => Promise.reject(new Error('unused')),
      verify: () => Promise.resolve(false),
    },
  }).createSsoOnly({
    email: `gateway-key-${randomUUID()}@example.com`,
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

const ENV = {
  RELAY_PROFILE: 'production',
  RELAY_LOCAL_LOGIN: 'true',
  RELAY_AI_GATEWAY: 'true',
  RELAY_PROVIDER_CONNECTIONS: 'true',
  AI_GATEWAY_ADMIN_TOKEN: ADMIN_TOKEN,
  AI_GATEWAY_TIMEOUT_MS: '500',
};

describe('gateway keys API (REQ-423 part two)', () => {
  let h: ApiHarness;
  let gw: FakeGateway;
  let admin: Record<string, string>;
  let editor: Record<string, string>;
  beforeAll(async () => {
    gw = await fakeGateway();
    h = await startApi({
      env: { ...ENV, RELAY_GATEWAY_KEYS: 'true', AI_GATEWAY_ADMIN_URL: gw.url },
    });
    admin = await member(h, 'admin');
    editor = await member(h, 'editor');
  });
  afterAll(async () => {
    await h.close();
    await gw.close();
  });

  it('REQ-423: an admin mints a key, sees it once, and the audit row names the key but never holds it', async () => {
    const key = `prism_${randomBytes(32).toString('base64url')}`;
    gw.reply = (_req, res) => {
      json(res, 201, { ...view(null), key });
    };
    gw.calls.length = 0;
    const refused = await h.app.inject({
      method: 'POST',
      url: '/ai/gateway-keys',
      headers: editor,
      payload: INPUT,
    });
    expect(refused.statusCode).toBe(403);
    expect(gw.calls).toEqual([]);

    const res = await h.app.inject({
      method: 'POST',
      url: '/ai/gateway-keys',
      headers: admin,
      payload: INPUT,
    });
    expect(res.statusCode, res.body).toBe(201);
    expect(MintedGatewayKey.parse(res.json())).toEqual({ ...view(null), key });
    expect(res.headers['cache-control']).toBe('no-store');
    expect(gw.calls).toEqual([
      {
        url: `/admin/workspaces/${DEFAULT_WORKSPACE_ID}/gateway-keys`,
        method: 'POST',
        authorization: `Bearer ${ADMIN_TOKEN}`,
        body: JSON.stringify(INPUT),
      },
    ]);

    const audit = await h.tdb.pool.query<{
      target_id: string;
      summary: unknown;
      workspace_id: string;
    }>(
      `SELECT target_id, summary, workspace_id FROM audit_events
       WHERE action = 'ai_gateway_key_minted' ORDER BY id`,
    );
    expect(audit.rows).toEqual([
      {
        target_id: KEY_ID,
        workspace_id: DEFAULT_WORKSPACE_ID,
        summary: {
          label: 'Support bot',
          routes: ['openai-main/gpt-6-luna'],
          rpm_limit: 60,
          monthly_budget_micros: '5000000',
        },
      },
    ]);
    expect(JSON.stringify(audit.rows)).not.toContain('prism_');
  });

  it('REQ-423: the list never carries a key, and a revocation is audited', async () => {
    gw.reply = (_req, res) => {
      json(res, 200, { keys: [view(null)] });
    };
    const list = await h.app.inject({ method: 'GET', url: '/ai/gateway-keys', headers: admin });
    expect(list.statusCode, list.body).toBe(200);
    expect(GatewayKeyList.parse(list.json())).toEqual({ keys: [view(null)] });
    expect(list.body).not.toContain('prism_');
    expect(
      (await h.app.inject({ method: 'GET', url: '/ai/gateway-keys', headers: editor })).statusCode,
    ).toBe(403);

    // The gateway's clock may run behind the api's: a stamp 90 s old still audits, because the
    // key was active in the list read just before the revoke.
    const revokedAt = new Date(Date.now() - 90_000).toISOString();
    gw.reply = (req, res) => {
      if (req.method === 'GET') json(res, 200, { keys: [view(null)] });
      else json(res, 200, view(revokedAt));
    };
    gw.calls.length = 0;
    const revoked = await h.app.inject({
      method: 'POST',
      url: `/ai/gateway-keys/${KEY_ID}/revoke`,
      headers: admin,
    });
    expect(revoked.statusCode, revoked.body).toBe(200);
    expect(GatewayKey.parse(revoked.json()).revoked_at).toBe(revokedAt);
    expect(gw.calls.map((c) => [c.method, c.url])).toEqual([
      ['GET', `/admin/workspaces/${DEFAULT_WORKSPACE_ID}/gateway-keys`],
      ['POST', `/admin/workspaces/${DEFAULT_WORKSPACE_ID}/gateway-keys/${KEY_ID}/revoke`],
    ]);
    const audit = await h.tdb.pool.query<{ target_id: string; summary: unknown }>(
      `SELECT target_id, summary FROM audit_events WHERE action = 'ai_gateway_key_revoked'`,
    );
    expect(audit.rows).toEqual([{ target_id: KEY_ID, summary: { label: 'Support bot' } }]);
  });

  it("REQ-423: the gateway's refusals come back as 400, 404 and 409, and a bad body never reaches it", async () => {
    gw.calls.length = 0;
    const bad = await h.app.inject({
      method: 'POST',
      url: '/ai/gateway-keys',
      headers: admin,
      payload: { ...INPUT, label: 'a\u0000b' },
    });
    expect(bad.statusCode).toBe(400);
    const badId = await h.app.inject({
      method: 'POST',
      url: '/ai/gateway-keys/run:ws/revoke',
      headers: admin,
    });
    expect(badId.statusCode).toBe(400);
    expect(gw.calls).toEqual([]);

    for (const [status, code, want, wantCode] of [
      [400, 'unknown_route', 400, 'invalid_request'],
      [409, 'key_limit_reached', 409, 'key_limit_reached'],
    ] as const) {
      gw.reply = (_req, res) => {
        json(res, status, { error: { code, message: 'no' } });
      };
      const res = await h.app.inject({
        method: 'POST',
        url: '/ai/gateway-keys',
        headers: admin,
        payload: INPUT,
      });
      expect(res.statusCode).toBe(want);
      expect(errorOf(res.body).code).toBe(wantCode);
    }
    gw.reply = (_req, res) => {
      json(res, 404, { error: { code: 'not_found', message: 'key not found' } });
    };
    const missing = await h.app.inject({
      method: 'POST',
      url: `/ai/gateway-keys/${KEY_ID}/revoke`,
      headers: admin,
    });
    expect(missing.statusCode).toBe(404);
    const audit = await h.tdb.pool.query(
      `SELECT 1 FROM audit_events WHERE action LIKE 'ai_gateway_key_%'`,
    );
    expect(audit.rowCount).toBe(2);
  });

  it('REQ-423: a retried revoke of a key the gateway already revoked writes the missing row once, in its workspace', async () => {
    // The first revoke landed at the gateway but its row was lost, so the retry finds no row.
    const retryId = `ext_${randomUUID()}`;
    const revokedAt = '2026-12-08T11:00:00.000Z';
    const revoked = { ...view(revokedAt), id: retryId };
    gw.reply = (req, res) => {
      if (req.method === 'GET') json(res, 200, { keys: [revoked] });
      else json(res, 200, revoked);
    };
    for (let attempt = 0; attempt < 2; attempt++) {
      const res = await h.app.inject({
        method: 'POST',
        url: `/ai/gateway-keys/${retryId}/revoke`,
        headers: admin,
      });
      expect(res.statusCode, res.body).toBe(200);
      expect(GatewayKey.parse(res.json()).revoked_at).toBe(revokedAt);
    }
    const audit = await h.tdb.pool.query<{
      actor_type: string;
      summary: unknown;
      workspace_id: string;
    }>(
      `SELECT actor_type, summary, workspace_id FROM audit_events
        WHERE action = 'ai_gateway_key_revoked' AND target_id = $1`,
      [retryId],
    );
    expect(audit.rows).toEqual([
      {
        actor_type: 'user',
        summary: { label: 'Support bot', revoked_at: revokedAt, recorded_on_retry: true },
        workspace_id: DEFAULT_WORKSPACE_ID,
      },
    ]);
  });

  /** Points the fake gateway at a key it already revoked, as a retry finds it. */
  function revokedAtGateway(id: string): void {
    const revoked = { ...view('2026-12-08T11:00:00.000Z'), id };
    gw.reply = (req, res) => {
      if (req.method === 'GET') json(res, 200, { keys: [revoked] });
      else json(res, 200, revoked);
    };
  }
  const revokeRows = async (id: string) =>
    (
      await h.tdb.pool.query<{ summary: Record<string, unknown> }>(
        `SELECT summary FROM audit_events WHERE action = 'ai_gateway_key_revoked' AND target_id = $1`,
        [id],
      )
    ).rows;

  it('REQ-423: two concurrent retries of a revoke whose row was lost write it once', async () => {
    const id = `ext_${randomUUID()}`;
    revokedAtGateway(id);
    const retry = () =>
      h.app.inject({ method: 'POST', url: `/ai/gateway-keys/${id}/revoke`, headers: admin });
    // A SHARE lock lets both retries read but holds back any insert, so both reach the database
    // before either can write: the race happens every run, not by luck.
    const locker = await h.tdb.pool.connect();
    let answers: Awaited<ReturnType<typeof retry>>[];
    try {
      await locker.query('BEGIN');
      await locker.query('LOCK TABLE audit_events IN SHARE MODE');
      const both = Promise.all([retry(), retry()]);
      let waiting = 0;
      for (let i = 0; i < 300 && waiting < 2; i += 1) {
        const res = await locker.query<{ n: number }>(
          `SELECT count(*)::int AS n FROM pg_locks WHERE NOT granted
             AND database = (SELECT oid FROM pg_database WHERE datname = current_database())`,
        );
        waiting = res.rows[0]?.n ?? 0;
        if (waiting < 2) await sleep(10);
      }
      expect(waiting).toBe(2);
      await locker.query('COMMIT');
      answers = await both;
    } catch (err) {
      await locker.query('ROLLBACK');
      throw err;
    } finally {
      locker.release();
    }
    expect(answers.map((r) => r.statusCode)).toEqual([200, 200]);
    const rows = await revokeRows(id);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.summary).toMatchObject({ recorded_on_retry: true });
  });

  it('REQ-423: a retry finds a revoke row kept long before the gateway says the key was made, and adds none', async () => {
    const id = `ext_${randomUUID()}`;
    revokedAtGateway(id);
    // Backdated by the owner, more than a day before the gateway's created_at: no time bound may hide it.
    await h.tdb.pool.query(
      `INSERT INTO audit_events (occurred_at, workspace_id, actor_type, channel, area, action,
         target_type, target_id, outcome, summary)
       VALUES ('2025-06-01', $1, 'system', 'system', 'platform', 'ai_gateway_key_revoked',
         'ai_gateway_key', $2, 'success', '{"label": "Support bot"}')`,
      [DEFAULT_WORKSPACE_ID, id],
    );
    const res = await h.app.inject({
      method: 'POST',
      url: `/ai/gateway-keys/${id}/revoke`,
      headers: admin,
    });
    expect(res.statusCode, res.body).toBe(200);
    expect(await revokeRows(id)).toEqual([{ summary: { label: 'Support bot' } }]);
  });
});

describe('gateway keys API with the flag off (REQ-423 part two)', () => {
  it('REQ-423: the routes are not served and nothing reaches the gateway', async () => {
    const gw = await fakeGateway();
    const h = await startApi({ env: { ...ENV, AI_GATEWAY_ADMIN_URL: gw.url } });
    try {
      const admin = await member(h, 'admin');
      const res = await h.app.inject({ method: 'GET', url: '/ai/gateway-keys', headers: admin });
      expect(res.statusCode).toBe(404);
      expect(gw.calls).toEqual([]);
    } finally {
      await h.close();
      await gw.close();
    }
  });
});
