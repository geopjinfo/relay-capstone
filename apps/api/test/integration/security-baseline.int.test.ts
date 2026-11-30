import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ErrorBody } from '@relay/contract';
import {
  createApiKeyRepository,
  createAuditRepository,
  createUnitOfWork,
  createUserRepository,
  DEFAULT_ORG_ID,
  DEFAULT_SCOPE,
  DEFAULT_WORKSPACE_ID,
} from '@relay/db';
import { mintApiKey } from '../../src/lib/api-key.js';
import { createArgon2Hasher } from '../../src/lib/password.js';
import { TOTP_STEP_SECONDS, totpAt } from '../../src/lib/totp.js';
import { createUserAdminService } from '../../src/services/user-admin-service.js';
import { AUTH, startApi, type ApiHarness } from '../support/api-harness.js';

const PASSWORD = 'correct horse battery staple';

describe('security baseline (production)', () => {
  let h: ApiHarness;
  beforeAll(async () => {
    h = await startApi({ env: { RELAY_PROFILE: 'production', RELAY_LOCAL_LOGIN: 'true' } });
  });
  afterAll(async () => {
    await h.close();
  });

  it('REQ-269: the demo token, any API key and a viewer session read /docs; nothing else does', async () => {
    const docs = (headers: Record<string, string>) =>
      h.app.inject({ method: 'GET', url: '/docs/json', headers });
    expect((await docs({})).statusCode).toBe(401);
    expect((await docs(AUTH)).statusCode).toBe(200);

    const minted = mintApiKey('test');
    await createApiKeyRepository(h.db, DEFAULT_SCOPE).create({
      id: 'key_docs0001',
      name: 'docs',
      prefix: minted.prefix,
      secretSha256: minted.secretSha256,
      scopes: ['runs:read'],
      createdByUserId: null,
      expiresAt: null,
    });
    expect((await docs({ authorization: `Bearer ${minted.key}` })).statusCode).toBe(200);

    const admin = createUserAdminService({
      uow: createUnitOfWork(h.db, (ex) => ({
        users: createUserRepository(ex),
        audit: createAuditRepository(ex),
      })),
      hasher: createArgon2Hasher(),
    });
    const created = await admin.create({
      email: 'viewer@example.com',
      displayName: null,
      password: PASSWORD,
      orgId: DEFAULT_ORG_ID,
      orgRole: 'member',
      workspaceId: DEFAULT_WORKSPACE_ID,
      workspaceRole: 'viewer',
    });
    if (!created.ok) throw new Error(created.error.message);
    const { totp_secret: secret } = await h.db
      .selectFrom('user_credentials')
      .select('totp_secret')
      .where('user_id', '=', created.value.userId)
      .executeTakeFirstOrThrow();
    const login = await h.app.inject({
      method: 'POST',
      url: '/auth/login',
      headers: { 'x-relay-csrf': '1', 'content-type': 'application/json' },
      payload: JSON.stringify({
        email: 'viewer@example.com',
        password: PASSWORD,
        code: totpAt(secret, Math.floor(Date.now() / 1000 / TOTP_STEP_SECONDS)),
      }),
    });
    expect(login.statusCode).toBe(200);
    const cookie = String(login.headers['set-cookie']).split(';')[0] ?? '';
    const page = await h.app.inject({ method: 'GET', url: '/docs/', headers: { cookie } });
    expect(page.statusCode).toBe(200);
    expect(page.headers['content-type']).toMatch(/text\/html/);
  });

  it('REQ-269: the small routes refuse a body over their own limit with a 413 naming it', async () => {
    const cases = [
      { url: '/auth/login', bytes: 9 * 1024, limit: '8 KiB', headers: {} },
      { url: '/auth/logout', bytes: 2 * 1024, limit: '1 KiB', headers: {} },
      { url: '/api-keys', bytes: 9 * 1024, limit: '8 KiB', headers: AUTH },
      { url: '/api-keys/key_nope0001/revoke', bytes: 2 * 1024, limit: '1 KiB', headers: AUTH },
    ];
    for (const c of cases) {
      const res = await h.app.inject({
        method: 'POST',
        url: c.url,
        headers: { ...c.headers, 'x-relay-csrf': '1', 'content-type': 'application/json' },
        payload: JSON.stringify({ pad: 'x'.repeat(c.bytes) }),
      });
      expect(res.statusCode, c.url).toBe(413);
      expect(ErrorBody.parse(JSON.parse(res.body)).error, c.url).toEqual({
        code: 'payload_too_large',
        message: `Body is over the ${c.limit} limit`,
      });
    }
  });
});
