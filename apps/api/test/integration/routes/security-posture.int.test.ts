import { randomUUID } from 'node:crypto';
import { sql } from 'kysely';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { SecurityPostureResponse } from '@relay/contract';
import {
  createApiKeyRepository,
  createAuditRepository,
  DEFAULT_SCOPE,
  DEFAULT_WORKSPACE_ID,
  type AuditArea,
  type AuditOutcome,
  type WorkspaceRole,
} from '@relay/db';
import { mintApiKey } from '../../../src/lib/api-key.js';
import { AUTH, startApi, type ApiHarness } from '../../support/api-harness.js';

// REQ-600, D-1575: the security page's warnings, refused sign-ins and audit highlights.

const url = '/security/posture';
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

describe('security posture (production)', () => {
  let h: ApiHarness;
  beforeAll(async () => {
    h = await startApi({
      env: {
        RELAY_PROFILE: 'production',
        RELAY_SECRETS: 'true',
        RELAY_SECRETS_KEK: Buffer.alloc(32, 7).toString('base64'),
      },
    });
    await h.seed();
  });
  afterAll(async () => {
    await h.close();
  });

  it('REQ-600: warnings come from the published seeds, members, keys, secrets and the demo token, most severe first', async () => {
    const admin = await member(h, 'idp-admin', 'admin');
    const viewer = await member(h, 'idp-viewer', 'viewer');
    const gone = await member(h, 'gone-admin', 'admin', true);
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
    for (const absent of [viewer, gone, 'key_posture_fresh', 'wf_runaway', 'wf_slow_fulfillment'])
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
    await audit(h, 'workflows', 'publish', 'denied');
    await audit(h, 'workflows', 'publish', 'success');

    const posture = await postureOf(h);
    const events = posture.security_events.map((e) => `${e.area}:${e.action}:${e.outcome}`);
    expect(events.slice(0, 2)).toEqual(['auth:login_refused:denied', 'auth:login:failure']);
    expect(events).not.toContain('auth:login:success');

    const highlights = posture.audit_highlights.map((e) => `${e.area}:${e.action}:${e.outcome}`);
    expect(highlights.slice(0, 2)).toEqual([
      'workflows:publish:denied',
      'members:role_changed:success',
    ]);
    expect(highlights).not.toContain('workflows:publish:success');
    expect(highlights).not.toContain('auth:login_refused:denied');
    const ids = posture.audit_highlights.map((e) => BigInt(e.id));
    expect(ids).toEqual([...ids].sort((a, b) => (a > b ? -1 : a < b ? 1 : 0)));
  });

  it('REQ-600: only owners and admins can read it; an API key never can', async () => {
    const headers = await key(h, 'key_posture_caller', 1);
    const res = await h.app.inject({ method: 'GET', url, headers });
    expect(res.statusCode, res.body).toBe(403);
  });
});

describe('security posture with require_totp_for_admins on', () => {
  it('REQ-600: no MFA warning, since admins must enrol before they can act', async () => {
    const h = await startApi({
      env: { RELAY_PROFILE: 'production', RELAY_REQUIRE_TOTP_FOR_ADMINS: '1' },
    });
    try {
      await member(h, 'idp-admin-required', 'admin');
      expect((await postureOf(h)).warnings.map((w) => w.code)).not.toContain('admin_without_mfa');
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
