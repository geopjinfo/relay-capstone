import { randomBytes, randomUUID } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createLocalSecretCipher } from '@relay/clients';
import { AiRunKey, ErrorBody, RUN_KEY_SEAL_NAME, type WorkspaceRole } from '@relay/contract';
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

// REQ-416 part two, D-1529: an admin mints the workspace's run key through the api, which seals
// it under the workspace key; the gateway here is a stand-in that records each call.

const ADMIN_TOKEN = `prism-admin-${'x'.repeat(32)}`;
const KEK = randomBytes(32);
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
    email: `run-key-${randomUUID()}@example.com`,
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

describe('workspace run key API (REQ-416 part two)', () => {
  let h: ApiHarness;
  let gw: FakeGateway;
  let admin: Record<string, string>;
  let viewer: Record<string, string>;
  const keys: string[] = [];
  beforeAll(async () => {
    gw = await fakeGateway();
    h = await startApi({
      env: {
        RELAY_PROFILE: 'production',
        RELAY_LOCAL_LOGIN: 'true',
        RELAY_SECRETS: 'true',
        RELAY_SECRETS_KEK: KEK.toString('base64'),
        RELAY_AI_GATEWAY: 'true',
        RELAY_PROVIDER_CONNECTIONS: 'true',
        AI_GATEWAY_ADMIN_URL: gw.url,
        AI_GATEWAY_ADMIN_TOKEN: ADMIN_TOKEN,
        AI_GATEWAY_TIMEOUT_MS: '500',
      },
    });
    admin = await member(h, 'admin');
    viewer = await member(h, 'viewer');
  });
  afterAll(async () => {
    await h.close();
    await gw.close();
  });

  const mintAnswer = () => {
    gw.reply = (_req, res) => {
      const key = `prk_${randomBytes(32).toString('base64url')}`;
      keys.push(key);
      json(res, 200, { keyId: `run:${DEFAULT_WORKSPACE_ID}`, key });
    };
  };

  it('REQ-416: an admin mints, the key is stored sealed to its generation, and members read only its id', async () => {
    expect(
      (await h.app.inject({ method: 'GET', url: '/ai/run-key', headers: viewer })).statusCode,
    ).toBe(404);
    mintAnswer();
    const refused = await h.app.inject({ method: 'POST', url: '/ai/run-key', headers: viewer });
    expect(refused.statusCode).toBe(403);
    expect(gw.calls).toEqual([]);

    const first = await h.app.inject({ method: 'POST', url: '/ai/run-key', headers: admin });
    expect(first.statusCode, first.body).toBe(200);
    expect(AiRunKey.parse(first.json())).toMatchObject({
      keyId: `run:${DEFAULT_WORKSPACE_ID}`,
      generation: 1,
    });
    expect(first.headers['cache-control']).toBe('no-store');
    expect(gw.calls).toEqual([
      {
        url: `/admin/workspaces/${DEFAULT_WORKSPACE_ID}/run-key`,
        method: 'POST',
        authorization: `Bearer ${ADMIN_TOKEN}`,
        body: '',
      },
    ]);
    const second = await h.app.inject({ method: 'POST', url: '/ai/run-key', headers: admin });
    expect(second.json<AiRunKey>().generation).toBe(2);
    expect(second.body).not.toContain(keys[1]);

    const read = await h.app.inject({ method: 'GET', url: '/ai/run-key', headers: viewer });
    expect(read.json<AiRunKey>()).toEqual(second.json());

    const row = await h.tdb.pool.query<{ ciphertext: Buffer; generation: number }>(
      `SELECT ciphertext, generation FROM ai_run_keys WHERE workspace_id = $1`,
      [DEFAULT_WORKSPACE_ID],
    );
    const wrapped = await h.tdb.pool.query<{ kek_id: string; wrapped_key: Buffer }>(
      `SELECT kek_id, wrapped_key FROM workspace_keys WHERE workspace_id = $1`,
      [DEFAULT_WORKSPACE_ID],
    );
    const stored = row.rows[0];
    const wk = wrapped.rows[0];
    if (stored === undefined || wk === undefined) throw new Error('nothing stored');
    const cipher = createLocalSecretCipher(KEK);
    const dataKey = await cipher.unwrap(DEFAULT_WORKSPACE_ID, {
      kekId: wk.kek_id,
      wrappedKey: wk.wrapped_key,
    });
    const ref = { workspaceId: DEFAULT_WORKSPACE_ID, name: RUN_KEY_SEAL_NAME, version: 2 };
    expect(cipher.open(dataKey, ref, stored.ciphertext)).toBe(keys[1]);

    const audit = await h.tdb.pool.query<{
      target_id: string;
      summary: unknown;
      workspace_id: string;
    }>(
      `SELECT target_id, summary, workspace_id FROM audit_events
       WHERE action = 'ai_run_key_minted' ORDER BY id`,
    );
    expect(audit.rows.map((r) => r.workspace_id)).toEqual([
      DEFAULT_WORKSPACE_ID,
      DEFAULT_WORKSPACE_ID,
    ]);
    expect(JSON.stringify(audit.rows)).not.toContain('prk_');
  });

  it("REQ-416: a key at the gateway under the run key's id is a 409 that leaves the stored key alone", async () => {
    gw.reply = (_req, res) => {
      json(res, 409, { error: { code: 'run_key_taken', message: 'taken' } });
    };
    const before = await h.app.inject({ method: 'GET', url: '/ai/run-key', headers: admin });
    const res = await h.app.inject({ method: 'POST', url: '/ai/run-key', headers: admin });
    expect(res.statusCode).toBe(409);
    expect(errorOf(res.body).code).toBe('run_key_taken');
    const after = await h.app.inject({ method: 'GET', url: '/ai/run-key', headers: admin });
    expect(after.json()).toEqual(before.json());
    // The lease went back: the next mint goes through.
    mintAnswer();
    const next = await h.app.inject({ method: 'POST', url: '/ai/run-key', headers: admin });
    expect(next.statusCode, next.body).toBe(200);
  });
});
