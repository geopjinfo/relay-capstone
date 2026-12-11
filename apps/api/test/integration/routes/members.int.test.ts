import { createHash, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { ErrorBody, InviteCreated, WorkspaceMembers } from '@relay/contract';
import {
  createAccessRepository,
  createAuditRepository,
  createMembersRepository,
  createSessionRepository,
  createUnitOfWork,
  createUserRepository,
  DEFAULT_SCOPE,
  DEFAULT_WORKSPACE_ID,
  type WorkspaceRole,
} from '@relay/db';
import { mintSessionToken, sessionCookie } from '../../../src/lib/session-token.js';
import { createAccessAdminService } from '../../../src/services/access-admin-service.js';
import { AUTH, startApi, type ApiHarness } from '../../support/api-harness.js';

const LOCAL_ONLY = { RELAY_PROFILE: 'production', RELAY_LOCAL_LOGIN: 'true' };
// Invitations need a sign-in that verifies email. Discovery waits for the first OIDC sign-in,
// which these tests never start, so the issuer is never contacted.
const WITH_OIDC = {
  ...LOCAL_ONLY,
  RELAY_OIDC_LOGIN: 'true',
  RELAY_OIDC_ISSUER: 'https://idp.example.test',
  RELAY_OIDC_CLIENT_ID: 'relay',
  RELAY_OIDC_CLIENT_SECRET: 'unused',
  RELAY_OIDC_REDIRECT_URL: 'http://localhost:8080/auth/oidc/callback',
};

let h: ApiHarness;
beforeAll(async () => {
  h = await startApi({ env: WITH_OIDC });
});
afterAll(async () => h.close());

const members = '/workspace/members';
const invites = '/workspace/invites';
const accept = `${invites}/accept`;

async function account(name: string, role: WorkspaceRole | null, verified = false, api = h) {
  const id = `usr_${randomUUID()}`;
  const email = `${name}@example.com`;
  await api.db.insertInto('users').values({ id, email }).execute();
  if (role !== null) {
    await api.db
      .insertInto('workspace_memberships')
      .values({ workspace_id: DEFAULT_WORKSPACE_ID, user_id: id, role })
      .execute();
  }
  const minted = mintSessionToken();
  await createSessionRepository(api.db).create({
    id: `ses_${randomUUID()}`,
    tokenSha256: minted.tokenSha256,
    userId: id,
    method: verified ? 'oidc' : 'local',
    expiresAt: new Date(Date.now() + 60_000),
    userAgent: null,
    ...(verified ? { verifiedEmail: email } : {}),
  });
  const [cookie] = sessionCookie(minted.token, 60).split(';');
  if (cookie === undefined) throw new Error('missing session cookie');
  return { id, email, headers: { cookie, 'x-relay-csrf': '1' } };
}

/** The `user-access` tool's service, wired as the command wires it. */
const operatorService = () =>
  createAccessAdminService({
    uow: createUnitOfWork(h.db, (ex) => ({
      users: createUserRepository(ex),
      access: createAccessRepository(ex, DEFAULT_SCOPE),
      members: createMembersRepository(ex, DEFAULT_SCOPE),
      audit: createAuditRepository(ex, DEFAULT_SCOPE),
    })),
  });

it('REQ-435: owner and admin sessions manage members with transactional audit diffs', async () => {
  const owner = await account('own', 'owner');
  const admin = await account('adm', 'admin');
  const viewer = await account('view', 'viewer');
  const list = await h.app.inject({ url: members, headers: admin.headers });
  expect(list.statusCode).toBe(200);
  const roster = WorkspaceMembers.parse(list.json());
  expect(roster.current_user_id).toBe(admin.id);
  expect(roster.members).toContainEqual({ user_id: owner.id, email: owner.email, role: 'owner' });
  expect(roster.members).toContainEqual({
    user_id: viewer.id,
    email: viewer.email,
    role: 'viewer',
  });
  for (const headers of [viewer.headers, AUTH]) {
    expect((await h.app.inject({ url: members, headers })).statusCode).toBe(403);
  }
  const change = (id: string, role: WorkspaceRole, headers = admin.headers) =>
    h.app.inject({ method: 'PATCH', url: `${members}/${id}`, headers, payload: { role } });
  expect((await change(owner.id, 'viewer')).statusCode).toBe(403);
  expect((await change(viewer.id, 'owner')).statusCode).toBe(403);
  expect((await change(viewer.id, 'editor')).statusCode).toBe(200);
  expect(
    (
      await h.app.inject({
        method: 'DELETE',
        url: `${members}/${viewer.id}`,
        headers: admin.headers,
      })
    ).statusCode,
  ).toBe(204);
  const audit = await h.db
    .selectFrom('audit_events')
    .select(['actor_id', 'summary'])
    .where('area', '=', 'members')
    .where('target_id', '=', viewer.id)
    .orderBy('id')
    .execute();
  expect(audit).toEqual([
    { actor_id: admin.id, summary: { before: { role: 'viewer' }, after: { role: 'editor' } } },
    { actor_id: admin.id, summary: { before: { role: 'editor' }, after: null } },
  ]);
});

it('REQ-435: concurrent owner changes leave an owner and a last-owner conflict', async () => {
  const first = await account('first', 'owner');
  const second = await account('second', 'owner');
  // This test uses its own pair even when run after the roster test.
  await h.db
    .updateTable('workspace_memberships')
    .set({ role: 'admin' })
    .where('role', '=', 'owner')
    .where('user_id', 'not in', [first.id, second.id])
    .execute();
  const results = await Promise.all(
    [first, second].map(({ id, headers }) =>
      h.app.inject({
        method: 'PATCH',
        url: `${members}/${id}`,
        headers,
        payload: { role: 'admin' },
      }),
    ),
  );
  expect(results.map((res) => res.statusCode).sort()).toEqual([200, 409]);
  const owner = await h.db
    .selectFrom('workspace_memberships')
    .select('user_id')
    .where('role', '=', 'owner')
    .executeTakeFirstOrThrow();
  const remaining = owner.user_id === first.id ? first : second;
  expect(
    (
      await h.app.inject({
        method: 'DELETE',
        url: `${members}/${remaining.id}`,
        headers: remaining.headers,
      })
    ).statusCode,
  ).toBe(409);
  await expect(
    h.db.deleteFrom('workspace_memberships').where('user_id', '=', remaining.id).execute(),
  ).rejects.toMatchObject({ code: '23514' });
});

it('REQ-435: concurrent api and user-access owner demotions serialize cleanly', async () => {
  const first = await account('race-operator', 'owner');
  const second = await account('race-api', 'owner');
  await onlyOwners(first.id, second.id);
  const [operatorSettled, apiSettled] = await Promise.allSettled([
    operatorService().setRole(first.email, 'admin'),
    h.app.inject({
      method: 'PATCH',
      url: `${members}/${second.id}`,
      headers: second.headers,
      payload: { role: 'admin' },
    }),
  ] as const);
  expect(operatorSettled.status).toBe('fulfilled');
  expect(apiSettled.status).toBe('fulfilled');
  if (operatorSettled.status !== 'fulfilled' || apiSettled.status !== 'fulfilled') {
    const reasons = [operatorSettled, apiSettled]
      .filter((result) => result.status === 'rejected')
      .map((result): unknown => result.reason);
    expect(reasons).not.toContainEqual(expect.objectContaining({ code: '23514' }));
    return;
  }
  const outcomes = [
    operatorSettled.value.ok ? 'success' : operatorSettled.value.error.code,
    apiSettled.value.statusCode === 200
      ? 'success'
      : ErrorBody.parse(apiSettled.value.json()).error.code,
  ];
  expect(outcomes.sort()).toEqual(['revision_conflict', 'success']);
  const owners = await h.db
    .selectFrom('workspace_memberships')
    .select('user_id')
    .where('role', '=', 'owner')
    .execute();
  expect(owners).toHaveLength(1);
});

/** `keep` as the only owners: every other owner becomes an admin, so tests can run in any order. */
async function onlyOwners(...keep: string[]) {
  await h.db
    .updateTable('workspace_memberships')
    .set({ role: 'admin' })
    .where('role', '=', 'owner')
    .where('user_id', 'not in', keep)
    .execute();
}

const disable = (id: string) =>
  h.db.updateTable('users').set({ disabled_at: new Date() }).where('id', '=', id).execute();

it('REQ-435: the last enabled owner cannot remove themselves while the other owner is disabled', async () => {
  const owner = await account('enabled-remove', 'owner');
  const other = await account('disabled-remove', 'owner');
  await onlyOwners(owner.id, other.id);
  await disable(other.id);
  const removed = await h.app.inject({
    method: 'DELETE',
    url: `${members}/${owner.id}`,
    headers: owner.headers,
  });
  expect(removed.statusCode).toBe(409);
  expect(removed.json()).toMatchObject({ error: { code: 'revision_conflict' } });
  // The disabled owner still goes: an enabled owner remains.
  const disabledGone = await h.app.inject({
    method: 'DELETE',
    url: `${members}/${other.id}`,
    headers: owner.headers,
  });
  expect(disabledGone.statusCode).toBe(204);
});

it('REQ-435: the last enabled owner cannot be demoted while the other owner is disabled', async () => {
  const owner = await account('enabled-demote', 'owner');
  const other = await account('disabled-demote', 'owner');
  await onlyOwners(owner.id, other.id);
  await disable(other.id);
  const demoted = await h.app.inject({
    method: 'PATCH',
    url: `${members}/${owner.id}`,
    headers: owner.headers,
    payload: { role: 'admin' },
  });
  expect(demoted.statusCode).toBe(409);
  expect(demoted.json()).toMatchObject({ error: { code: 'revision_conflict' } });
  const disabledDemoted = await h.app.inject({
    method: 'PATCH',
    url: `${members}/${other.id}`,
    headers: owner.headers,
    payload: { role: 'admin' },
  });
  expect(disabledDemoted.statusCode).toBe(200);
});

it('REQ-435: user-access cannot remove or demote the last enabled owner while the other is disabled', async () => {
  const owner = await account('enabled-operator', 'owner');
  const other = await account('disabled-operator', 'owner');
  await onlyOwners(owner.id, other.id);
  await disable(other.id);
  const operator = operatorService();
  for (const res of [
    await operator.remove(owner.email),
    await operator.setRole(owner.email, 'admin'),
  ]) {
    expect(res).toMatchObject({ ok: false, error: { code: 'revision_conflict' } });
  }
  expect(await createAccessRepository(h.db, DEFAULT_SCOPE).accessOf(owner.id)).toMatchObject({
    role: 'owner',
  });
  expect((await operator.setRole(other.email, 'admin')).ok).toBe(true);
  expect((await operator.remove(other.email)).ok).toBe(true);
});

it('REQ-435: a verified nonmember redeems only the current token once and expired tokens fail', async () => {
  const admin = await account('inviter', 'admin');
  const recipient = await account('recipient', null, true);
  const mismatch = await account('mismatch', null, true);
  const unverified = await account('unverified', null);
  const issue = (email: string, role: WorkspaceRole = 'editor') =>
    h.app.inject({
      method: 'POST',
      url: invites,
      headers: admin.headers,
      payload: { email, role },
    });
  const redeem = (token: string, headers: Record<string, string> = recipient.headers) =>
    h.app.inject({ method: 'POST', url: accept, headers, payload: { token } });
  expect((await issue(recipient.email, 'owner')).statusCode).toBe(403);
  const old = InviteCreated.parse((await issue(recipient.email)).json());
  const issued = await issue(recipient.email.toUpperCase());
  expect(issued.statusCode).toBe(201);
  expect(issued.headers['cache-control']).toContain('no-store');
  const invite = InviteCreated.parse(issued.json());
  const stored = await h.db
    .selectFrom('workspace_invites')
    .select('token_sha256')
    .where('id', '=', invite.id)
    .executeTakeFirstOrThrow();
  expect(stored.token_sha256).toEqual(createHash('sha256').update(invite.token).digest());
  expect((await redeem(old.token)).statusCode).toBe(404);
  expect((await redeem(invite.token, mismatch.headers)).statusCode).toBe(403);
  expect((await redeem(invite.token, AUTH)).statusCode).toBe(403);
  expect(
    (await redeem(invite.token, { cookie: recipient.headers.cookie, 'x-relay-csrf': '0' }))
      .statusCode,
  ).toBe(403);
  const local = InviteCreated.parse((await issue(unverified.email)).json());
  expect((await redeem(local.token, unverified.headers)).statusCode).toBe(403);
  const results = await Promise.all([redeem(invite.token), redeem(invite.token)]);
  expect(results.map((res) => res.statusCode).sort()).toEqual([201, 404]);
  expect(results.find((res) => res.statusCode === 201)?.json()).toMatchObject({
    user_id: recipient.id,
    role: 'editor',
  });
  await h.db
    .updateTable('workspace_invites')
    .set({ expires_at: new Date(0) })
    .where('id', '=', local.id)
    .execute();
  expect((await redeem(local.token)).statusCode).toBe(404);
  const audit = await h.db
    .selectFrom('audit_events')
    .selectAll()
    .where('area', '=', 'members')
    .execute();
  expect(JSON.stringify(audit)).not.toContain(invite.token);
  expect(JSON.stringify(audit)).not.toContain(recipient.email);
  expect(audit).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        actor_id: recipient.id,
        action: 'invite_accepted',
        summary: { before: null, after: { role: 'editor' }, invite_id: invite.id },
      }),
    ]),
  );
});

it('REQ-435: removing a directly provisioned member revokes the earlier invitation', async () => {
  const admin = await account('removal-admin', 'admin');
  const recipient = await account('removal-recipient', null, true);
  const issued = await h.app.inject({
    method: 'POST',
    url: invites,
    headers: admin.headers,
    payload: { email: recipient.email, role: 'editor' },
  });
  expect(issued.statusCode).toBe(201);
  const { token } = InviteCreated.parse(issued.json());
  const operator = createAccessRepository(h.db, DEFAULT_SCOPE);
  await operator.setRole(recipient.id, 'viewer');
  const removed = await h.app.inject({
    method: 'DELETE',
    url: `${members}/${recipient.id}`,
    headers: admin.headers,
  });
  expect(removed.statusCode).toBe(204);
  const redeemed = await h.app.inject({
    method: 'POST',
    url: accept,
    headers: recipient.headers,
    payload: { token },
  });
  expect(redeemed.statusCode).toBe(404);
  expect(await operator.accessOf(recipient.id)).toBeNull();
});

it('REQ-435: operator removal revokes the pending invitation so it cannot be redeemed', async () => {
  const admin = await account('operator-admin', 'admin');
  const recipient = await account('operator-recipient', null, true);
  const issued = await h.app.inject({
    method: 'POST',
    url: invites,
    headers: admin.headers,
    payload: { email: recipient.email, role: 'editor' },
  });
  expect(issued.statusCode).toBe(201);
  const { token } = InviteCreated.parse(issued.json());
  const operator = operatorService();
  expect((await operator.setRole(recipient.email, 'viewer')).ok).toBe(true);
  expect((await operator.remove(recipient.email)).ok).toBe(true);
  const redeemed = await h.app.inject({
    method: 'POST',
    url: accept,
    headers: recipient.headers,
    payload: { token },
  });
  expect(redeemed.statusCode).toBe(404);
  expect(await createAccessRepository(h.db, DEFAULT_SCOPE).accessOf(recipient.id)).toBeNull();
});

it('REQ-435: a local-only deployment refuses invitations with verified_sign_in_not_configured and keeps the roster', async () => {
  const local = await startApi({ env: LOCAL_ONLY });
  try {
    const admin = await account('local-admin', 'admin', false, local);
    const refused = await local.app.inject({
      method: 'POST',
      url: invites,
      headers: admin.headers,
      payload: { email: 'local-invitee@example.com', role: 'editor' },
    });
    expect(refused.statusCode).toBe(409);
    const { error } = ErrorBody.parse(refused.json());
    expect(error.code).toBe('verified_sign_in_not_configured');
    expect(error.message).toContain('RELAY_OIDC_LOGIN');
    expect(
      await local.db
        .selectFrom('workspace_invites')
        .select('id')
        .where('email', '=', 'local-invitee@example.com')
        .execute(),
    ).toEqual([]);
    // Refused only to managers: a viewer still hears it may not manage members.
    const viewer = await account('local-viewer', 'viewer', false, local);
    expect(
      (
        await local.app.inject({
          method: 'POST',
          url: invites,
          headers: viewer.headers,
          payload: { email: 'local-invitee@example.com', role: 'editor' },
        })
      ).statusCode,
    ).toBe(403);
    const roster = await local.app.inject({ url: members, headers: admin.headers });
    expect(roster.statusCode).toBe(200);
    expect(WorkspaceMembers.parse(roster.json()).members).toContainEqual({
      user_id: admin.id,
      email: admin.email,
      role: 'admin',
    });
  } finally {
    await local.close();
  }
});

it('REQ-435: graded does not register management or acceptance routes', async () => {
  const graded = await startApi();
  try {
    expect((await graded.app.inject({ url: members, headers: AUTH })).statusCode).toBe(404);
    expect(
      (await graded.app.inject({ method: 'POST', url: accept, headers: AUTH, payload: {} }))
        .statusCode,
    ).toBe(404);
  } finally {
    await graded.close();
  }
});
