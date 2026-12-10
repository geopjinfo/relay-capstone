import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AccessPolicy } from '@relay/contract';
import {
  createApiKeyRepository,
  createSessionRepository,
  DEFAULT_ORG_ID,
  DEFAULT_SCOPE,
} from '@relay/db';
import { mintApiKey } from '../../../src/lib/api-key.js';
import { mintSessionToken, sessionCookie } from '../../../src/lib/session-token.js';
import { AUTH, startApi, type ApiHarness } from '../../support/api-harness.js';

// REQ-729 in single mode: one install-wide policy under /settings/access, or a fixed one from env.
const JSON_HEADERS = { ...AUTH, 'content-type': 'application/json' };
let h: ApiHarness;
let locked: ApiHarness;

beforeAll(async () => {
  [h, locked] = await Promise.all([
    startApi({ env: { RELAY_PROFILE: 'production', RELAY_LOCAL_LOGIN: 'true' } }),
    startApi({
      env: {
        RELAY_PROFILE: 'production',
        RELAY_LOCAL_LOGIN: 'true',
        RELAY_ACCESS_MODE: 'allowed_domains',
        RELAY_ACCESS_DOMAINS: 'acme.io, Acme.dev',
        RELAY_ACCESS_DEFAULT_ROLE: 'editor',
      },
    }),
  ]);
});
afterAll(async () => {
  await Promise.all([h.close(), locked.close()]);
});

const put = (api: ApiHarness, body: unknown) =>
  api.app.inject({
    method: 'PUT',
    url: '/settings/access',
    headers: JSON_HEADERS,
    payload: JSON.stringify(body),
  });

describe('install access policy (REQ-729)', () => {
  it('REQ-729: an install with no policy reads invite only; a change is saved and audited', async () => {
    const first = await h.app.inject({ url: '/settings/access', headers: AUTH });
    expect(first.statusCode, first.body).toBe(200);
    expect(AccessPolicy.parse(JSON.parse(first.body))).toMatchObject({
      mode: 'invite_only',
      domains: [],
      default_role: 'viewer',
      locked_by_env: false,
      updated_at: null,
    });
    const res = await put(h, { mode: 'anyone', domains: ['acme.io'], default_role: 'approver' });
    expect(res.statusCode, res.body).toBe(200);
    const body = AccessPolicy.parse(JSON.parse(res.body));
    expect(body).toMatchObject({ mode: 'anyone', domains: ['acme.io'], default_role: 'approver' });
    // Single mode trusts the install's admins, so no domain needs DNS proof.
    expect(body.domain_status).toEqual([
      { domain: 'acme.io', state: 'not_needed', txt_name: null, txt_value: null },
    ]);
    const audit = await h.db
      .selectFrom('audit_events')
      .select(['summary', 'target_type', 'target_id'])
      .where('area', '=', 'auth')
      .where('action', '=', 'access_policy_changed')
      .executeTakeFirstOrThrow();
    expect(audit).toMatchObject({
      target_type: 'access_policy',
      target_id: 'install',
      summary: { mode: 'anyone', domains: 1, role: 'approver' },
    });
    const again = AccessPolicy.parse(
      JSON.parse((await h.app.inject({ url: '/settings/access', headers: AUTH })).body),
    );
    expect(again.mode).toBe('anyone');
  });

  it('REQ-729: a key without settings:manage can neither read nor change the policy', async () => {
    const k = mintApiKey('test');
    await createApiKeyRepository(h.db, DEFAULT_SCOPE).create({
      id: 'key_access',
      name: 'access',
      prefix: k.prefix,
      secretSha256: k.secretSha256,
      scopes: ['runs:read', 'workflows:write'],
      createdByUserId: null,
      expiresAt: null,
    });
    const headers = { authorization: `Bearer ${k.key}`, 'content-type': 'application/json' };
    expect((await h.app.inject({ url: '/settings/access', headers })).statusCode).toBe(403);
    const res = await h.app.inject({
      method: 'PUT',
      url: '/settings/access',
      headers,
      payload: JSON.stringify({ mode: 'anyone', domains: [], default_role: 'editor' }),
    });
    expect(res.statusCode).toBe(403);
  });

  it('REQ-729: bad bodies are refused', async () => {
    for (const body of [
      { mode: 'allowed_domains', domains: [], default_role: 'viewer' },
      { mode: 'invite_only', domains: ['not a domain'], default_role: 'viewer' },
      { mode: 'invite_only', domains: [], default_role: 'viewer', extra: true },
    ]) {
      expect((await put(h, body)).statusCode).toBe(400);
    }
  });

  it('REQ-729: a policy set from env is read back locked and refuses a change', async () => {
    const res = await locked.app.inject({ url: '/settings/access', headers: AUTH });
    expect(res.statusCode, res.body).toBe(200);
    expect(AccessPolicy.parse(JSON.parse(res.body))).toMatchObject({
      mode: 'allowed_domains',
      domains: ['acme.io', 'acme.dev'],
      default_role: 'editor',
      locked_by_env: true,
      updated_at: null,
    });
    expect(
      (await put(locked, { mode: 'invite_only', domains: [], default_role: 'viewer' })).statusCode,
    ).toBe(403);
  });

  it("REQ-729: the org route does not exist in single mode, even for the org's owner", async () => {
    const id = `usr_${randomUUID()}`;
    await h.db.insertInto('users').values({ id, email: 'solo@example.com' }).execute();
    await h.db
      .insertInto('org_memberships')
      .values({ user_id: id, org_id: DEFAULT_ORG_ID, role: 'owner' })
      .execute();
    const minted = mintSessionToken();
    await createSessionRepository(h.db).create({
      id: `ses_${randomUUID()}`,
      tokenSha256: minted.tokenSha256,
      userId: id,
      method: 'local',
      expiresAt: new Date(Date.now() + 60_000),
      userAgent: null,
    });
    const cookie = sessionCookie(minted.token, 60).split(';')[0] ?? '';
    const res = await h.app.inject({
      url: '/orgs/default/access',
      headers: { cookie, 'x-relay-csrf': '1' },
    });
    expect(res.statusCode).toBe(404);
  });
});
