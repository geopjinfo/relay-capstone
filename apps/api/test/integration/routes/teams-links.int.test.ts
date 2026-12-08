import { createHash, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  CreatedApiKey,
  ErrorBody,
  ProductionApproval,
  TeamsLink,
  TeamsLinkList,
  TeamsLinkPreview,
  TriggerResponse,
} from '@relay/contract';
import {
  createAuditRepository,
  createSessionRepository,
  createTeamsLinkRepository,
  createUnitOfWork,
  createUserRepository,
  DEFAULT_ORG_ID,
  DEFAULT_SCOPE,
  DEFAULT_WORKSPACE_ID,
} from '@relay/db';
import { hashSessionToken, mintSessionToken } from '../../../src/lib/session-token.js';
import { createTeamsLinkService } from '../../../src/services/teams-link-service.js';
import { createUserAdminService } from '../../../src/services/user-admin-service.js';
import { AUTH, startApi, type ApiHarness } from '../../support/api-harness.js';
import { pauseAtApproval } from '../../support/pause.js';

// REQ-462 part three, D-1357: a Teams account is linked to the signed-in person who spends the
// one-time code Teams offered, and an approval decided from Teams reads back as such.
const JSON_TYPE = { 'content-type': 'application/json' };
const EXPENSE = 'wf_expense_approval';
const TENANT = '0b1c2d3e-4f50-4617-8899-aabbccddeeff';
const OTHER_TENANT = '9f8e7d6c-5b4a-4392-8170-6f5e4d3c2b1a';
const errorOf = (body: string) => ErrorBody.parse(JSON.parse(body)).error;
const sha = (s: string) => createHash('sha256').update(s, 'utf8').digest();

let h: ApiHarness;
let seq = 0;

/** A fresh Entra object id per call, so tests don't share accounts. */
const aad = (): string => {
  seq += 1;
  return `0000000a-0000-4000-8000-${seq.toString(16).padStart(12, '0')}`;
};

async function member(): Promise<{ id: string; headers: Record<string, string> }> {
  seq += 1;
  const made = await createUserAdminService({
    uow: createUnitOfWork(h.db, (ex) => ({
      users: createUserRepository(ex),
      audit: createAuditRepository(ex),
    })),
    hasher: {
      hash: () => Promise.reject(new Error('unused')),
      verify: () => Promise.resolve(false),
    },
  }).createSsoOnly({
    email: `teams${String(seq)}@example.com`,
    displayName: null,
    orgId: DEFAULT_ORG_ID,
    orgRole: 'member',
    workspaceId: DEFAULT_WORKSPACE_ID,
    workspaceRole: 'viewer',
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
  return {
    id: made.value.userId,
    headers: { cookie: `__Host-relay_session=${minted.token}`, 'x-relay-csrf': '1' },
  };
}

/** What the messaging endpoint does for an unlinked press: a code for that Teams account. */
async function offer(aadObjectId: string, tenantId = TENANT): Promise<string> {
  const service = createTeamsLinkService({
    uow: createUnitOfWork(h.db, (ex) => ({
      teamsLinks: createTeamsLinkRepository(ex, DEFAULT_SCOPE),
      audit: createAuditRepository(ex, DEFAULT_SCOPE),
    })),
  });
  const res = await service.offer({ tenantId, aadObjectId, userName: 'Ana‮Lima\u0007' });
  if (!res.ok) throw new Error(res.error.message);
  return res.value.code;
}

const link = (
  headers: Record<string, string>,
  code: string,
  shown: { tenant_id?: string; aad_object_id?: string },
) =>
  h.app.inject({
    method: 'POST',
    url: '/teams/links',
    headers: { ...headers, ...JSON_TYPE },
    payload: JSON.stringify({ code, ...shown }),
  });

const confirm = (headers: Record<string, string>, code: string, aadObjectId: string) =>
  link(headers, code, { tenant_id: TENANT, aad_object_id: aadObjectId });

beforeAll(async () => {
  h = await startApi({
    env: {
      RELAY_PROFILE: 'production',
      RELAY_LOCAL_LOGIN: 'true',
      RELAY_SECRETS: 'true',
      RELAY_SECRETS_KEK: Buffer.alloc(32, 9).toString('base64'),
      RELAY_WEBHOOKS: 'true',
      RELAY_TEAMS_APPROVALS: 'true',
      RELAY_TEAMS_APP_ID: '11111111-2222-4333-8444-555555555555',
      RELAY_TEAMS_APP_PASSWORD: 'teams-app-client-secret-for-tests',
      RELAY_TEAMS_TENANT_ID: TENANT,
      RELAY_PUBLIC_URL: 'https://relay.example.com',
    },
  });
  await h.seed();
});
afterAll(async () => {
  await h.close();
});

describe('/teams/links (production, RELAY_TEAMS_APPROVALS on)', () => {
  it('REQ-462: a signed-in person spends a code once, links that Teams account, and it is audited', async () => {
    const m = await member();
    const who = aad();
    const code = await offer(who);
    const res = await confirm(m.headers, code, who);
    expect(res.statusCode).toBe(201);
    expect(TeamsLink.parse(JSON.parse(res.body))).toMatchObject({
      tenant_id: TENANT,
      aad_object_id: who,
    });
    const listed = await h.app.inject({ method: 'GET', url: '/teams/links', headers: m.headers });
    expect(TeamsLinkList.parse(JSON.parse(listed.body)).links).toEqual([
      expect.objectContaining({ tenant_id: TENANT, aad_object_id: who }),
    ]);
    const again = await confirm((await member()).headers, code, who);
    expect(again.statusCode).toBe(422);
    expect(errorOf(again.body).code).toBe('teams_link_invalid');
    const audit = await h.db
      .selectFrom('audit_events')
      .select(['actor_id', 'action', 'target_id', 'summary'])
      .where('area', '=', 'auth')
      .where('action', '=', 'teams_linked')
      .where('actor_id', '=', m.id)
      .execute();
    expect(audit).toEqual([
      {
        actor_id: m.id,
        action: 'teams_linked',
        target_id: m.id,
        summary: { tenant_id: TENANT, aad_object_id: who },
      },
    ]);
  });

  it('REQ-462: a preview shows whose Teams account a code is for, without using it', async () => {
    const m = await member();
    const who = aad();
    const code = await offer(who);
    const preview = (headers: Record<string, string>) =>
      h.app.inject({
        method: 'POST',
        url: '/teams/links/preview',
        headers: { ...headers, ...JSON_TYPE },
        payload: JSON.stringify({ code }),
      });
    const res = await preview(m.headers);
    expect(res.statusCode).toBe(200);
    const body = TeamsLinkPreview.parse(JSON.parse(res.body));
    // The name comes back as plain text: no bidi override or control character survives.
    expect(body).toMatchObject({ tenant_id: TENANT, aad_object_id: who, user_name: 'Ana Lima' });
    const left = Date.parse(body.expires_at) - Date.now();
    expect(left).toBeGreaterThan(9 * 60_000);
    expect(left).toBeLessThanOrEqual(10 * 60_000 + 5_000);
    expect((await preview(AUTH)).statusCode).toBe(403);
    // Still unspent.
    expect((await confirm(m.headers, code, who)).statusCode).toBe(201);
    expect((await preview(m.headers)).statusCode).toBe(422);
  });

  it('REQ-462: a link names the account the preview showed; another account is refused and the code stays unspent', async () => {
    const m = await member();
    const who = aad();
    const code = await offer(who);
    for (const shown of [
      { tenant_id: TENANT, aad_object_id: aad() },
      { tenant_id: OTHER_TENANT, aad_object_id: who },
    ]) {
      const res = await link(m.headers, code, shown);
      expect(res.statusCode).toBe(422);
      expect(errorOf(res.body).code).toBe('teams_link_invalid');
      expect(errorOf(res.body).message).toContain('another Teams account');
    }
    // The account is required, and in the lower-case form Teams sends.
    expect((await link(m.headers, code, { aad_object_id: who })).statusCode).toBe(400);
    expect((await link(m.headers, code, { tenant_id: TENANT })).statusCode).toBe(400);
    expect(
      (await link(m.headers, code, { tenant_id: TENANT, aad_object_id: who.toUpperCase() }))
        .statusCode,
    ).toBe(400);
    expect((await confirm(m.headers, code, who)).statusCode).toBe(201);
    // A spent code is refused as unknown, not as a mismatch.
    const spent = await confirm(m.headers, code, who);
    expect(spent.statusCode).toBe(422);
    expect(errorOf(spent.body).message).not.toContain('another Teams account');
  });

  it('REQ-462: an expired code is a 422 over the API too', async () => {
    const who = aad();
    const code = await offer(who);
    await h.db
      .updateTable('teams_link_codes')
      .set({
        created_at: new Date(Date.now() - 20 * 60_000),
        expires_at: new Date(Date.now() - 1_000),
      })
      .where('code_hash', '=', sha(code))
      .execute();
    const res = await confirm((await member()).headers, code, who);
    expect(res.statusCode).toBe(422);
    expect(errorOf(res.body).code).toBe('teams_link_invalid');
  });

  it('REQ-462: an API key can not call the link routes, whatever its scopes', async () => {
    const made = await h.app.inject({
      method: 'POST',
      url: '/api-keys',
      headers: { ...AUTH, ...JSON_TYPE },
      payload: JSON.stringify({
        name: 'teams-probe',
        scopes: ['workflows:read', 'runs:read', 'runs:write', 'approvals:read', 'approvals:decide'],
      }),
    });
    const key = CreatedApiKey.parse(JSON.parse(made.body));
    const bearer = { authorization: `Bearer ${key.key}` };
    const who = aad();
    const code = await offer(who);
    expect((await confirm(bearer, code, who)).statusCode).toBe(403);
    expect(
      (await h.app.inject({ method: 'GET', url: '/teams/links', headers: bearer })).statusCode,
    ).toBe(403);
  });

  it('REQ-462: only a person links: the demo token is refused and the code stays usable', async () => {
    const who = aad();
    const code = await offer(who);
    const res = await confirm(AUTH, code, who);
    expect(res.statusCode).toBe(403);
    expect(errorOf(res.body).message).toMatch(/signed-in session/);
    expect((await confirm((await member()).headers, code, who)).statusCode).toBe(201);
  });

  it('REQ-462: moving a link to someone else records that the first person lost it', async () => {
    const first = await member();
    const second = await member();
    const who = aad();
    await confirm(first.headers, await offer(who), who);
    expect((await confirm(second.headers, await offer(who), who)).statusCode).toBe(201);
    const rows = await h.db
      .selectFrom('audit_events')
      .select(['action', 'target_id', 'summary'])
      .where('action', '=', 'teams_unlinked')
      .where('target_id', '=', first.id)
      .execute();
    expect(rows).toEqual([
      {
        action: 'teams_unlinked',
        target_id: first.id,
        summary: { tenant_id: TENANT, aad_object_id: who, moved_to: second.id },
      },
    ]);
  });

  it('REQ-462: removing a membership leaves the link in place', async () => {
    const m = await member();
    const who = aad();
    await confirm(m.headers, await offer(who), who);
    await h.db.deleteFrom('workspace_memberships').where('user_id', '=', m.id).execute();
    const kept = await h.db
      .selectFrom('teams_user_links')
      .select('user_id')
      .where('aad_object_id', '=', who)
      .execute();
    expect(kept).toEqual([{ user_id: m.id }]);
  });

  it('REQ-462: a malformed code is a 400 and an unknown one a 422', async () => {
    const m = await member();
    const who = aad();
    expect((await confirm(m.headers, 'short', who)).statusCode).toBe(400);
    const unknown = await confirm(m.headers, 'A'.repeat(43), who);
    expect(unknown.statusCode).toBe(422);
    expect(errorOf(unknown.body).code).toBe('teams_link_invalid');
  });

  it('REQ-462: a person removes their own link, and only their own', async () => {
    const m = await member();
    const other = await member();
    const who = aad();
    await confirm(m.headers, await offer(who), who);
    const del = (headers: Record<string, string>) =>
      h.app.inject({ method: 'DELETE', url: `/teams/links/${TENANT}/${who}`, headers });
    expect((await del(other.headers)).statusCode).toBe(404);
    expect((await del(m.headers)).statusCode).toBe(204);
    expect((await del(m.headers)).statusCode).toBe(404);
    const malformed = await h.app.inject({
      method: 'DELETE',
      url: `/teams/links/${TENANT}/not-a-guid`,
      headers: m.headers,
    });
    expect(malformed.statusCode).toBe(400);
    const audit = await h.db
      .selectFrom('audit_events')
      .select(['actor_id', 'target_id', 'summary'])
      .where('action', '=', 'teams_unlinked')
      .where('actor_id', '=', m.id)
      .execute();
    expect(audit).toEqual([
      { actor_id: m.id, target_id: m.id, summary: { tenant_id: TENANT, aad_object_id: who } },
    ]);
    const listed = await h.app.inject({ method: 'GET', url: '/teams/links', headers: m.headers });
    expect(TeamsLinkList.parse(JSON.parse(listed.body)).links).toEqual([]);
  });

  it('REQ-462: an approval decided from Teams reads back with decided_via teams', async () => {
    const m = await member();
    const trigger = await h.app.inject({
      method: 'POST',
      url: `/hooks/${EXPENSE}`,
      headers: { ...JSON_TYPE, 'x-relay-secret': 'whsec_expense_774' },
      payload: JSON.stringify({ employee_email: 'dev1@example.com', amount_usd: 250 }),
    });
    const { run_id } = TriggerResponse.parse(JSON.parse(trigger.body));
    const approvalId = `apr_teams_${String((seq += 1))}`;
    await pauseAtApproval(h.db, run_id, { approvalId });
    // The decision service records a Teams press like this; the press handling is the next part.
    await h.db
      .updateTable('approvals')
      .set({
        status: 'approved',
        decided_by: m.id,
        decided_at: new Date(),
        decided_via: 'teams',
        decided_by_user_id: m.id,
        decided_role: 'approver',
      })
      .where('id', '=', approvalId)
      .execute();
    const res = await h.app.inject({
      method: 'GET',
      url: `/approvals/${approvalId}`,
      headers: AUTH,
    });
    expect(res.statusCode).toBe(200);
    expect(ProductionApproval.parse(JSON.parse(res.body))).toMatchObject({
      decided_via: 'teams',
      decided_by_user_id: m.id,
      decided_role: 'approver',
    });
  });
});
