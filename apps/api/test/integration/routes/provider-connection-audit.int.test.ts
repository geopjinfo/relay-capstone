import { randomUUID } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { Writable } from 'node:stream';
import { pino } from 'pino';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ErrorBody, type WorkspaceRole } from '@relay/contract';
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

// REQ-424 part two, D-1740: registering and toggling a provider connection each leave one audit
// row. The gateway here is a stand-in that answers as the real one does.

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
    email: `connection-audit-${randomUUID()}@example.com`,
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

const API_KEY = `sk-audit-${randomUUID()}`;
const CONNECTION = {
  id: randomUUID(),
  provider: 'openai',
  baseUrl: 'https://api.openai.com/v1',
  models: ['gpt-test'],
  enabled: false,
  keyLastFour: API_KEY.slice(-4),
  keyFingerprint: 'f'.repeat(64),
};

describe('provider connection audit (REQ-424 part two)', () => {
  let h: ApiHarness;
  let gw: FakeGateway;
  let admin: Record<string, string>;
  let editor: Record<string, string>;
  const lines: string[] = [];
  beforeAll(async () => {
    gw = await fakeGateway();
    const logger = pino(
      { level: 'info' },
      new Writable({
        write(chunk: Buffer, _enc, done) {
          lines.push(chunk.toString());
          done();
        },
      }),
    );
    h = await startApi({
      logger,
      env: {
        RELAY_PROFILE: 'production',
        RELAY_LOCAL_LOGIN: 'true',
        RELAY_AI_GATEWAY: 'true',
        RELAY_PROVIDER_CONNECTIONS: 'true',
        AI_GATEWAY_ADMIN_URL: gw.url,
        AI_GATEWAY_ADMIN_TOKEN: ADMIN_TOKEN,
        AI_GATEWAY_TIMEOUT_MS: '500',
      },
    });
    admin = await member(h, 'admin');
    editor = await member(h, 'editor');
  });
  afterAll(async () => {
    await h.close();
    await gw.close();
  });

  const send = (
    headers: Record<string, string>,
    method: 'POST' | 'PUT',
    url: string,
    body: unknown,
  ) =>
    h.app.inject({
      method,
      url,
      headers: { ...headers, ...JSON_TYPE },
      payload: JSON.stringify(body),
    });
  const register = (headers: Record<string, string>) =>
    send(headers, 'POST', '/ai/connections', {
      provider: CONNECTION.provider,
      baseUrl: CONNECTION.baseUrl,
      models: CONNECTION.models,
      apiKey: API_KEY,
    });
  const toggle = (headers: Record<string, string>, enabled: boolean) =>
    send(headers, 'PUT', `/ai/connections/${CONNECTION.id}/enabled`, { enabled });
  const rows = async () =>
    (
      await h.tdb.pool.query<{ action: string; target_id: string; summary: unknown }>(
        `SELECT action, target_id, summary FROM audit_events
         WHERE action LIKE 'ai_connection_%' ORDER BY occurred_at, id`,
      )
    ).rows;

  it('REQ-424: registering and toggling a connection each write one audit row that never holds the key', async () => {
    gw.reply = (req, res) => {
      json(res, 200, req.method === 'PUT' ? { ...CONNECTION, enabled: true } : CONNECTION);
    };
    const created = await register(admin);
    expect(created.statusCode, created.body).toBe(200);
    const enabled = await toggle(admin, true);
    expect(enabled.statusCode, enabled.body).toBe(200);
    const audit = await rows();
    expect(audit).toEqual([
      {
        action: 'ai_connection_added',
        target_id: CONNECTION.id,
        summary: {
          provider: 'openai',
          base_url: CONNECTION.baseUrl,
          models: ['gpt-test'],
          enabled: false,
          key_last_four: CONNECTION.keyLastFour,
        },
      },
      {
        action: 'ai_connection_enabled_changed',
        target_id: CONNECTION.id,
        summary: { enabled: true },
      },
    ]);
    const all = await h.tdb.pool.query<{ row: string }>(
      `SELECT row_to_json(a)::text AS row FROM audit_events a`,
    );
    expect(all.rows.map((r) => r.row).join('\n')).not.toContain(API_KEY.slice(0, -4));
  });

  it('REQ-424: a lost gateway answer is a 500 with no row and an outcome-unknown log line', async () => {
    const before = (await rows()).length;
    gw.reply = (_req, res) => {
      json(res, 502, {});
    };
    expect((await register(admin)).statusCode).toBe(500);
    expect((await toggle(admin, false)).statusCode).toBe(500);
    gw.reply = (_req, res) => {
      json(res, 200, { unexpected: true });
    };
    expect((await toggle(admin, false)).statusCode).toBe(500);
    expect(await rows()).toHaveLength(before);
    const unknown = lines.filter((l) => l.includes('ai connection change outcome unknown'));
    expect(unknown).toHaveLength(3);
    expect(unknown.join('\n')).toContain(CONNECTION.id);
    expect(lines.join('\n')).not.toContain(API_KEY.slice(0, -4));
  });

  it('REQ-424: a refused or unknown connection change writes no row, and an editor cannot make one', async () => {
    const before = (await rows()).length;
    gw.reply = (_req, res) => {
      json(res, 404, { error: { code: 'not_found', message: 'nope' } });
    };
    expect((await toggle(admin, true)).statusCode).toBe(404);
    gw.reply = (_req, res) => {
      json(res, 400, { error: { code: 'invalid_request', message: 'not allowlisted' } });
    };
    expect((await register(admin)).statusCode).toBe(400);
    expect((await toggle(admin, true)).statusCode).toBe(400);
    const calls = gw.calls.length;
    expect((await register(editor)).statusCode).toBe(403);
    expect((await toggle(editor, true)).statusCode).toBe(403);
    expect(gw.calls).toHaveLength(calls);
    expect(await rows()).toHaveLength(before);
    expect(errorOf((await register(editor)).body).code).toBe('forbidden');
  });

  it('REQ-424: a change whose audit row cannot be written answers 500 and logs it as unaudited', async () => {
    gw.reply = (_req, res) => {
      json(res, 200, { ...CONNECTION, enabled: false });
    };
    await h.tdb.pool.query(`
      CREATE FUNCTION refuse_connection_audit() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN RAISE EXCEPTION 'audit refused'; END $$;
      CREATE TRIGGER refuse_connection_audit BEFORE INSERT ON audit_events
        FOR EACH ROW WHEN (NEW.action LIKE 'ai_connection_%') EXECUTE FUNCTION refuse_connection_audit();
    `);
    try {
      const before = (await rows()).length;
      for (const res of [await toggle(admin, false), await register(admin)]) {
        expect(res.statusCode).toBe(500);
        expect(errorOf(res.body)).toEqual({ code: 'internal_error', message: 'Internal error' });
      }
      expect(await rows()).toHaveLength(before);
      const unaudited = lines.filter((l) => l.includes('ai connection change unaudited'));
      expect(unaudited).toHaveLength(2);
      expect(unaudited[0]).toContain('ai_connection_enabled_changed');
      expect(unaudited[1]).toContain('ai_connection_added');
      for (const line of unaudited) expect(line).toContain(CONNECTION.id);
    } finally {
      await h.tdb.pool.query(
        'DROP TRIGGER refuse_connection_audit ON audit_events; DROP FUNCTION refuse_connection_audit()',
      );
    }
  });

  it('REQ-411: a full workspace answers 409 connection_limit_reached and writes no row (#464)', async () => {
    const before = (await rows()).length;
    gw.reply = (_req, res) => {
      json(res, 400, { error: { code: 'connection_limit', message: 'limit' } });
    };
    const full = await register(admin);
    expect(full.statusCode).toBe(409);
    expect(errorOf(full.body)).toEqual({
      code: 'connection_limit_reached',
      message: 'Workspace provider connection limit reached',
    });
    expect(await rows()).toHaveLength(before);
  });

  it('REQ-424: each connection test writes one ai_connection_tested row with its outcome (#464)', async () => {
    const before = (await rows()).length;
    const probe = (headers: Record<string, string>) =>
      send(headers, 'POST', `/ai/connections/${CONNECTION.id}/test`, {});
    for (const ok of [true, false]) {
      gw.reply = (_req, res) => {
        json(res, 200, { ok });
      };
      const res = await probe(admin);
      expect(res.statusCode, res.body).toBe(200);
      expect(JSON.parse(res.body)).toEqual({ ok });
    }
    expect((await rows()).slice(before)).toEqual([
      { action: 'ai_connection_tested', target_id: CONNECTION.id, summary: { ok: true } },
      { action: 'ai_connection_tested', target_id: CONNECTION.id, summary: { ok: false } },
    ]);
    // A lost answer may still have probed the provider, but it changed nothing to reconcile (#1345).
    const changes = lines.filter((l) => l.includes('ai connection change outcome unknown')).length;
    const tests = lines.filter((l) => l.includes('ai connection test outcome unknown')).length;
    gw.reply = (_req, res) => {
      json(res, 502, {});
    };
    expect((await probe(admin)).statusCode).toBe(500);
    expect((await probe(editor)).statusCode).toBe(403);
    expect(await rows()).toHaveLength(before + 2);
    const lost = lines.filter((l) => l.includes('ai connection test outcome unknown'));
    expect(lost).toHaveLength(tests + 1);
    expect(lost.at(-1)).toContain(CONNECTION.id);
    expect(lines.filter((l) => l.includes('ai connection change outcome unknown'))).toHaveLength(
      changes,
    );
  });
});
