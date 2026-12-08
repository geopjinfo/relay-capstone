import { randomUUID } from 'node:crypto';
import { sql } from 'kysely';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { SecurityPostureResponse } from '@relay/contract';
import {
  createApiKeyRepository,
  createAuditRepository,
  createSessionRepository,
  DEFAULT_SCOPE,
  DEFAULT_WORKSPACE_ID,
  type AuditArea,
  type AuditOutcome,
  type WorkspaceRole,
} from '@relay/db';
import { mintApiKey } from '../../../src/lib/api-key.js';
import { mintSessionToken, sessionCookie } from '../../../src/lib/session-token.js';
import { AUTH, startApi, type ApiHarness } from '../../support/api-harness.js';
import { startMockIdp, type MockIdp } from '../../support/mock-oidc.js';

// REQ-600, D-1575: the security page's warnings, refused sign-ins and audit highlights.

const url = '/security/posture';
const REDIRECT = 'http://localhost:8080/auth/oidc/callback';
const ssoEnv = (idp: MockIdp, mfa: 'amr' | 'idp'): Record<string, string> => ({
  RELAY_PROFILE: 'production',
  RELAY_OIDC_LOGIN: 'true',
  RELAY_OIDC_ISSUER: idp.issuer,
  RELAY_OIDC_CLIENT_ID: idp.clientId,
  RELAY_OIDC_CLIENT_SECRET: idp.clientSecret,
  RELAY_OIDC_REDIRECT_URL: REDIRECT,
  RELAY_OIDC_MFA: mfa,
});
const JSON_AUTH = { ...AUTH, 'content-type': 'application/json' };

async function member(h: ApiHarness, name: string, role: WorkspaceRole, disabled = false) {
  const id = `usr_${randomUUID()}`;
  await h.db
    .insertInto('users')
    .values({ id, email: `${name}@example.com`, ...(disabled ? { disabled_at: new Date() } : {}) })
    .execute();
  await h.db
    .insertInto('workspace_memberships')
    .values({ workspace_id: DEFAULT_WORKSPACE_ID, user_id: id, role })
    .execute();
  return id;
}

/** A local login, which always carries a TOTP secret. */
async function withLocalLogin(h: ApiHarness, userId: string) {
  await h.db
    .insertInto('user_credentials')
    .values({
      user_id: userId,
      password_hash: '$argon2id$v=19$m=19456,t=2,p=1$c2FsdA$aGFzaA',
      totp_secret: Buffer.alloc(20, 1),
    })
    .execute();
}

async function sessionOf(h: ApiHarness, userId: string) {
  const minted = mintSessionToken();
  await createSessionRepository(h.db).create({
    id: `ses_${randomUUID()}`,
    tokenSha256: minted.tokenSha256,
    userId,
    method: 'oidc',
    expiresAt: new Date(Date.now() + 60_000),
    userAgent: null,
  });
  const [cookie] = sessionCookie(minted.token, 60).split(';');
  if (cookie === undefined) throw new Error('missing session cookie');
  return { cookie };
}

async function key(h: ApiHarness, id: string, createdDaysAgo: number) {
  const k = mintApiKey('test');
  await createApiKeyRepository(h.db, DEFAULT_SCOPE).create({
    id,
    name: id,
    prefix: k.prefix,
    secretSha256: k.secretSha256,
    scopes: ['runs:read'],
    createdByUserId: null,
    expiresAt: null,
  });
  await sql`UPDATE api_keys SET created_at = now() - make_interval(days => ${createdDaysAgo})
             WHERE id = ${id}`.execute(h.db);
  return { authorization: `Bearer ${k.key}` };
}

const audit = (h: ApiHarness, area: AuditArea, action: string, outcome: AuditOutcome) =>
  createAuditRepository(h.db).append({
    actorType: 'system',
    actorId: null,
    channel: 'system',
    area,
    action,
    targetType: null,
    targetId: null,
    outcome,
    summary: { test: action },
    requestId: null,
    traceId: null,
  });

const postureOf = async (h: ApiHarness) => {
  const res = await h.app.inject({ method: 'GET', url, headers: AUTH });
  expect(res.statusCode, res.body).toBe(200);
  return SecurityPostureResponse.parse(JSON.parse(res.body));
};

describe('security posture (production, SSO with RELAY_OIDC_MFA=idp)', () => {
  let h: ApiHarness;
  let idp: MockIdp;
  beforeAll(async () => {
    idp = await startMockIdp({ redirectUri: REDIRECT });
    h = await startApi({
      env: {
        ...ssoEnv(idp, 'idp'),
        RELAY_SECRETS: 'true',
        RELAY_AI_INPUT_GUARD: 'true',
        RELAY_SECRETS_KEK: Buffer.alloc(32, 7).toString('base64'),
      },
    });
    await h.seed();
  });
  afterAll(async () => {
    await h.close();
    await idp.close();
  });

  it('REQ-600: warnings come from the published seeds, members, keys, secrets and the demo token, most severe first', async () => {
    const admin = await member(h, 'idp-admin', 'admin');
    const viewer = await member(h, 'idp-viewer', 'viewer');
    const gone = await member(h, 'gone-admin', 'admin', true);
    const local = await member(h, 'local-admin', 'admin');
    await withLocalLogin(h, local);
    await key(h, 'key_posture_idle', 120);
    await key(h, 'key_posture_fresh', 1);
    const put = await h.app.inject({
      method: 'PUT',
      url: '/secrets/POSTURE_OLD',
      headers: JSON_AUTH,
      payload: JSON.stringify({ value: 'v1' }),
    });
    expect(put.statusCode, put.body).toBe(201);
    await sql`UPDATE secrets SET created_at = now() - interval '200 days'
               WHERE name = 'POSTURE_OLD'`.execute(h.db);

    const posture = await postureOf(h);
    expect(posture.truncated).toBe(false);
    const codes = posture.warnings.map((w) => `${w.code}:${w.target_id ?? '-'}:${w.path ?? '-'}`);
    expect(codes).toEqual(
      expect.arrayContaining([
        'demo_token_accepted:-:-',
        'ai_input_unguarded:wf_support_triage:nodes.0',
        'webhook_unsigned:wf_support_triage:trigger',
        'webhook_unsigned:wf_expense_approval:trigger',
        `admin_without_mfa:${admin}:-`,
        'api_key_unused:key_posture_idle:-',
        'secret_never_rotated:POSTURE_OLD:-',
      ]),
    );
    const targets = posture.warnings.map((w) => w.target_id);
    for (const absent of [
      viewer,
      gone,
      local,
      'key_posture_fresh',
      'wf_runaway',
      'wf_slow_fulfillment',
    ])
      expect(targets).not.toContain(absent);
    expect(posture.warnings[0]).toMatchObject({
      code: 'demo_token_accepted',
      severity: 'high',
      fix: '#/settings/admin/system',
    });
    const ranks = posture.warnings.map((w) => ['high', 'medium', 'low'].indexOf(w.severity));
    expect(ranks).toEqual([...ranks].sort((a, b) => a - b));
    expect(posture.warnings.find((w) => w.code === 'ai_input_unguarded')).toMatchObject({
      version: 1,
      fix: '#/workflows/wf_support_triage/builder',
    });
    // The same data reads the same way.
    expect((await postureOf(h)).warnings).toEqual(posture.warnings);
  });

  it('REQ-600: refused sign-ins and audit highlights list newest first, each in its own lane', async () => {
    await audit(h, 'auth', 'login', 'success');
    await audit(h, 'auth', 'login', 'failure');
    await audit(h, 'auth', 'login_refused', 'denied');
    await audit(h, 'members', 'role_changed', 'success');
    await audit(h, 'data', 'setting_changed', 'success');
    await audit(h, 'workflows', 'publish', 'denied');
    await audit(h, 'workflows', 'publish', 'success');

    const posture = await postureOf(h);
    const events = posture.security_events.map((e) => `${e.area}:${e.action}:${e.outcome}`);
    expect(events.slice(0, 2)).toEqual(['auth:login_refused:denied', 'auth:login:failure']);
    expect(events).not.toContain('auth:login:success');

    const highlights = posture.audit_highlights.map((e) => `${e.area}:${e.action}:${e.outcome}`);
    expect(highlights.slice(0, 3)).toEqual([
      'workflows:publish:denied',
      'data:setting_changed:success',
      'members:role_changed:success',
    ]);
    expect(highlights).not.toContain('workflows:publish:success');
    expect(highlights).not.toContain('auth:login_refused:denied');
    const ids = posture.audit_highlights.map((e) => BigInt(e.id));
    expect(ids).toEqual([...ids].sort((a, b) => (a > b ? -1 : a < b ? 1 : 0)));
  });

  it('REQ-600: only owners and admins can read it; editors, viewers and API keys get 403', async () => {
    const keyed = await key(h, 'key_posture_caller', 1);
    expect((await h.app.inject({ method: 'GET', url, headers: keyed })).statusCode).toBe(403);
    for (const role of ['editor', 'viewer'] as const) {
      const headers = await sessionOf(h, await member(h, `caller-${role}`, role));
      const res = await h.app.inject({ method: 'GET', url, headers });
      expect(res.statusCode, `${role}: ${res.body}`).toBe(403);
    }
    const admin = await sessionOf(h, await member(h, 'caller-admin', 'admin'));
    expect((await h.app.inject({ method: 'GET', url, headers: admin })).statusCode).toBe(200);
  });
});

describe('security posture: admins with no local login', () => {
  let idp: MockIdp;
  beforeAll(async () => {
    idp = await startMockIdp({ redirectUri: REDIRECT });
  });
  afterAll(async () => idp.close());

  const codesWith = async (env: Record<string, string>) => {
    const h = await startApi({ env });
    try {
      await member(h, 'idp-only-admin', 'admin');
      return (await postureOf(h)).warnings.map((w) => w.code);
    } finally {
      await h.close();
    }
  };

  it('REQ-600: no MFA warning when SSO checks the second factor (amr) or SSO is off', async () => {
    expect(await codesWith(ssoEnv(idp, 'amr'))).not.toContain('admin_without_mfa');
    expect(await codesWith({ RELAY_PROFILE: 'production' })).not.toContain('admin_without_mfa');
  });

  it('REQ-600: no MFA warning with require_totp_for_admins on, since admins must enrol first', async () => {
    expect(
      await codesWith({ ...ssoEnv(idp, 'idp'), RELAY_REQUIRE_TOTP_FOR_ADMINS: '1' }),
    ).not.toContain('admin_without_mfa');
  });

  it('REQ-600: with the input guard and secrets off, the fix for those warnings is the Features page', async () => {
    const h = await startApi({ env: { RELAY_PROFILE: 'production' } });
    try {
      await h.seed();
      const warnings = (await postureOf(h)).warnings;
      for (const code of ['ai_input_unguarded', 'webhook_unsigned'] as const) {
        const found = warnings.filter((w) => w.code === code);
        expect(found.length, code).toBeGreaterThan(0);
        for (const w of found) expect(w.fix).toBe('#/settings/admin/features');
      }
    } finally {
      await h.close();
    }
  });
});

describe('security posture (graded)', () => {
  it('REQ-600: the graded profile has no such route', async () => {
    const h = await startApi();
    try {
      expect((await h.app.inject({ method: 'GET', url, headers: AUTH })).statusCode).toBe(404);
    } finally {
      await h.close();
    }
  });
});
