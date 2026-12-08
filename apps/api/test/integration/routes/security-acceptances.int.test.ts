import { randomUUID } from 'node:crypto';
import { sql } from 'kysely';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  SecurityAcceptance,
  SecurityAcceptanceList,
  SecurityPostureResponse,
} from '@relay/contract';
import {
  createApiKeyRepository,
  createSessionRepository,
  DEFAULT_SCOPE,
  DEFAULT_WORKSPACE_ID,
  type WorkspaceRole,
} from '@relay/db';
import { mintApiKey } from '../../../src/lib/api-key.js';
import { mintSessionToken } from '../../../src/lib/session-token.js';
import { AUTH, startApi, type ApiHarness } from '../../support/api-harness.js';

// REQ-602, D-1577: accepting a security page warning with a reason and a review date.

const JSON_AUTH = { ...AUTH, 'content-type': 'application/json' };
const DEMO = {
  code: 'demo_token_accepted',
  target_type: 'platform',
  target_id: null,
  version: null,
  path: null,
} as const;

async function sessionAs(h: ApiHarness, role: WorkspaceRole) {
  const userId = `usr_${randomUUID()}`;
  await h.db
    .insertInto('users')
    .values({ id: userId, email: `${userId}@example.com` })
    .execute();
  await h.db
    .insertInto('workspace_memberships')
    .values({ workspace_id: DEFAULT_WORKSPACE_ID, user_id: userId, role })
    .execute();
  const minted = mintSessionToken();
  await createSessionRepository(h.db).create({
    id: `ses_${randomUUID()}`,
    tokenSha256: minted.tokenSha256,
    userId,
    method: 'local',
    expiresAt: new Date(Date.now() + 60_000),
    userAgent: null,
  });
  return {
    cookie: `__Host-relay_session=${minted.token}`,
    'x-relay-csrf': '1',
    'content-type': 'application/json',
  };
}

/** An API key that was made long ago and never used, so the page raises `api_key_unused`. */
async function idleKey(h: ApiHarness, id: string) {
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
  await sql`UPDATE api_keys SET created_at = now() - interval '120 days' WHERE id = ${id}`.execute(
    h.db,
  );
}

const accept = (
  h: ApiHarness,
  body: Record<string, unknown>,
  headers: Record<string, string> = JSON_AUTH,
) =>
  h.app.inject({
    method: 'POST',
    url: '/security/acceptances',
    headers,
    payload: JSON.stringify(body),
  });

const demoWarning = async (h: ApiHarness) => {
  const res = await h.app.inject({ method: 'GET', url: '/security/posture', headers: AUTH });
  expect(res.statusCode, res.body).toBe(200);
  const w = SecurityPostureResponse.parse(JSON.parse(res.body)).warnings.find(
    (x) => x.code === 'demo_token_accepted',
  );
  if (w === undefined) throw new Error('the demo token warning is missing');
  return w;
};

describe('accepted risks (production)', () => {
  let h: ApiHarness;
  beforeAll(async () => {
    h = await startApi({ env: { RELAY_PROFILE: 'production', RELAY_LOCAL_LOGIN: 'true' } });
    await h.seed();
  });
  afterAll(async () => {
    await h.close();
  });

  it('REQ-602: accepting a raised warning stores the reason, shows it on the warning and is audited', async () => {
    expect((await demoWarning(h)).acceptance).toBeNull();
    const first = await accept(h, { ...DEMO, reason: '  Demo box, token rotates daily  ' });
    expect(first.statusCode, first.body).toBe(201);
    const made = SecurityAcceptance.parse(JSON.parse(first.body));
    expect(made).toMatchObject({
      code: 'demo_token_accepted',
      subject: 'platform|||',
      reason: 'Demo box, token rotates daily',
      review_at: null,
    });
    // Accepting it again is idempotent: the same row, nothing new written.
    const again = await accept(h, { ...DEMO, reason: 'other words' });
    expect(again.statusCode, again.body).toBe(200);
    expect(SecurityAcceptance.parse(JSON.parse(again.body)).id).toBe(made.id);

    const warning = await demoWarning(h);
    expect(warning.acceptance?.id).toBe(made.id);
    const list = await h.app.inject({ method: 'GET', url: '/security/acceptances', headers: AUTH });
    expect(list.statusCode).toBe(200);
    expect(
      SecurityAcceptanceList.parse(JSON.parse(list.body)).acceptances.map((a) => a.id),
    ).toEqual([made.id]);
    const audits = await sql<{ action: string; target_id: string }>`
      SELECT action, target_id FROM audit_events WHERE action LIKE 'security_risk_%'`.execute(h.db);
    expect(audits.rows).toEqual([{ action: 'security_risk_accepted', target_id: made.id }]);

    // Revoking raises the warning again; a second revoke finds nothing live.
    const revoke = () =>
      h.app.inject({
        method: 'POST',
        url: `/security/acceptances/${made.id}/revoke`,
        headers: AUTH,
      });
    expect((await revoke()).statusCode).toBe(200);
    expect((await revoke()).statusCode).toBe(404);
    expect((await demoWarning(h)).acceptance).toBeNull();
    const after = await sql<{ action: string }>`
      SELECT action FROM audit_events WHERE action LIKE 'security_risk_%' ORDER BY occurred_at`.execute(
      h.db,
    );
    expect(after.rows.map((r) => r.action)).toEqual([
      'security_risk_accepted',
      'security_risk_revoked',
    ]);
  });

  it('REQ-602: once the review date passes the warning shows again and a new acceptance is a new row', async () => {
    const review = new Date(Date.now() + 86_400_000).toISOString();
    const res = await accept(h, { ...DEMO, reason: 'until the cutover', review_at: review });
    expect(res.statusCode, res.body).toBe(201);
    const made = SecurityAcceptance.parse(JSON.parse(res.body));
    expect((await demoWarning(h)).acceptance?.id).toBe(made.id);

    await sql`UPDATE security_acceptances
              SET accepted_at = now() - interval '2 days', review_at = now() - interval '1 second'
              WHERE id = ${made.id}`.execute(h.db);
    expect((await demoWarning(h)).acceptance).toBeNull();

    const renewed = await accept(h, { ...DEMO, reason: 'cutover moved' });
    expect(renewed.statusCode, renewed.body).toBe(201);
    const next = SecurityAcceptance.parse(JSON.parse(renewed.body));
    expect(next.id).not.toBe(made.id);
    const rows = await sql<{ id: string; live: boolean }>`
      SELECT id, revoked_at IS NULL AS live FROM security_acceptances WHERE id IN (${made.id}, ${next.id})
      ORDER BY accepted_at`.execute(h.db);
    expect(rows.rows).toEqual([
      { id: made.id, live: false },
      { id: next.id, live: true },
    ]);
    // The lapsed row's end is audited, and the new acceptance names the row it replaced.
    const audits = await sql<{
      action: string;
      target_id: string;
      summary: Record<string, unknown>;
    }>`
      SELECT action, target_id, summary FROM audit_events
      WHERE target_id IN (${made.id}, ${next.id}) ORDER BY occurred_at, action`.execute(h.db);
    expect(audits.rows.map((r) => [r.action, r.target_id])).toEqual([
      ['security_risk_accepted', made.id],
      ['security_risk_accepted', next.id],
      ['security_risk_revoked', made.id],
    ]);
    expect(audits.rows[1]?.summary).toMatchObject({ replaced: [made.id] });
    expect(audits.rows[2]?.summary).toMatchObject({ lapsed: true });
    await h.app.inject({
      method: 'POST',
      url: `/security/acceptances/${next.id}/revoke`,
      headers: AUTH,
    });
  });

  it('REQ-602: an acceptance covers only its own subject, so a second idle key is a new warning', async () => {
    await idleKey(h, 'key_acc_one');
    const one = {
      code: 'api_key_unused',
      target_type: 'api_key',
      target_id: 'key_acc_one',
      version: null,
      path: null,
    };
    const res = await accept(h, { ...one, reason: 'break-glass key' });
    expect(res.statusCode, res.body).toBe(201);
    await idleKey(h, 'key_acc_two');
    const post = await h.app.inject({ method: 'GET', url: '/security/posture', headers: AUTH });
    const idle = SecurityPostureResponse.parse(JSON.parse(post.body)).warnings.filter(
      (w) => w.code === 'api_key_unused',
    );
    expect(idle.map((w) => [w.target_id, w.acceptance === null])).toEqual([
      ['key_acc_one', false],
      ['key_acc_two', true],
    ]);
  });

  it('REQ-602: revoking an unknown acceptance is 404', async () => {
    const res = await h.app.inject({
      method: 'POST',
      url: '/security/acceptances/acc_missing/revoke',
      headers: AUTH,
    });
    expect(res.statusCode, res.body).toBe(404);
  });

  it('REQ-602: a warning the page does not raise is 404; a blank reason or a past review date is 400', async () => {
    const missing = await accept(h, {
      ...DEMO,
      code: 'api_key_unused',
      target_type: 'api_key',
      target_id: 'key_none',
      reason: 'x',
    });
    expect(missing.statusCode, missing.body).toBe(404);
    expect((await accept(h, { ...DEMO, reason: '   ' })).statusCode).toBe(400);
    const past = await accept(h, {
      ...DEMO,
      reason: 'late',
      review_at: new Date(Date.now() - 1_000).toISOString(),
    });
    expect(past.statusCode, past.body).toBe(400);
    expect(JSON.parse(past.body)).toMatchObject({ error: { code: 'invalid_request' } });
  });

  it('REQ-602: owners and admins accept and revoke; editors and viewers get 403', async () => {
    for (const role of ['editor', 'viewer'] as const) {
      const res = await accept(h, { ...DEMO, reason: 'no' }, await sessionAs(h, role));
      expect(res.statusCode, `${role}: ${res.body}`).toBe(403);
    }
    const admin = await sessionAs(h, 'admin');
    const res = await accept(h, { ...DEMO, reason: 'admin says ok' }, admin);
    expect(res.statusCode, res.body).toBe(201);
    const made = SecurityAcceptance.parse(JSON.parse(res.body));
    expect(made.accepted_by).toMatch(/^usr_/);
    const viewer = await sessionAs(h, 'viewer');
    const revoke = await h.app.inject({
      method: 'POST',
      url: `/security/acceptances/${made.id}/revoke`,
      headers: viewer,
    });
    expect(revoke.statusCode).toBe(403);
    const ok = await h.app.inject({
      method: 'POST',
      url: `/security/acceptances/${made.id}/revoke`,
      headers: admin,
    });
    expect(ok.statusCode, ok.body).toBe(200);
  });
});

describe('accepted risks (graded)', () => {
  it('REQ-602: the graded profile has no such routes', async () => {
    const h = await startApi();
    try {
      expect(
        (await h.app.inject({ method: 'GET', url: '/security/acceptances', headers: AUTH }))
          .statusCode,
      ).toBe(404);
      expect((await accept(h, { ...DEMO, reason: 'x' })).statusCode).toBe(404);
    } finally {
      await h.close();
    }
  });
});
