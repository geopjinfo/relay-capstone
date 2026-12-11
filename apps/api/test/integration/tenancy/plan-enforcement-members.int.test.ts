import { randomBytes, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  ErrorBody,
  InviteCreated,
  OrgWorkspace,
  SwitcherOrg,
  WORKSPACE_HEADER,
} from '@relay/contract';
import {
  createAccessRepository,
  createAuditRepository,
  createMembersRepository,
  createOrgPlanRepository,
  createPlanUsageRepository,
  createSessionRepository,
  createUnitOfWork,
  DEFAULT_ORG_ID,
} from '@relay/db';
import { pino } from 'pino';
import { mintSessionToken, sessionCookie } from '../../../src/lib/session-token.js';
import { createMembersService } from '../../../src/services/members-service.js';
import { setTenancyMode } from '../../../src/tenancy/request-tenant.js';
import { startApi, type ApiHarness } from '../../support/api-harness.js';

// REQ-752 part two: workspace creates and member joins are held to the org plan in multi mode,
// through a relay_api login so the counts go through the owner's functions.
const MULTI = {
  RELAY_PROFILE: 'production',
  RELAY_TENANCY: 'multi',
  RELAY_DEMO_TOKEN: '',
  RELAY_DEMO_TOKEN_DISABLED: 'true',
  RELAY_LOCAL_LOGIN: 'true',
};
const JSON_TYPE = { 'content-type': 'application/json' };

interface Person {
  readonly id: string;
  readonly email: string;
  readonly token: string;
  readonly headers: Record<string, string>;
}

// Invites are accepted by an OIDC session, whose verified email the provider vouched for.
async function person(
  owner: ApiHarness,
  email: string,
  method: 'local' | 'oidc' = 'local',
): Promise<Person> {
  const id = `usr_${randomUUID()}`;
  await owner.db.insertInto('users').values({ id, email }).execute();
  const minted = mintSessionToken();
  await createSessionRepository(owner.db).create({
    id: `ses_${randomUUID()}`,
    tokenSha256: minted.tokenSha256,
    userId: id,
    method,
    expiresAt: new Date(Date.now() + 60_000),
    userAgent: null,
    ...(method === 'oidc' ? { verifiedEmail: email } : {}),
  });
  const cookie = sessionCookie(minted.token, 60).split(';')[0] ?? '';
  return { id, email, token: minted.token, headers: { cookie, 'x-relay-csrf': '1' } };
}

const send = (
  h: ApiHarness,
  who: { headers: Record<string, string> },
  url: string,
  body?: unknown,
  extra: Record<string, string> = {},
) =>
  h.app.inject({
    method: 'POST',
    url,
    headers: { ...who.headers, ...extra, ...(body === undefined ? {} : JSON_TYPE) },
    ...(body === undefined ? {} : { payload: JSON.stringify(body) }),
  });

const errorOf = (body: string) => ErrorBody.parse(JSON.parse(body)).error;

// Acceptance as the api wires it in multi mode, in the invite's workspace on the relay_api
// login: the accept route itself has no workspace to act in until REQ-732's token lookup.
function acceptIn(h: ApiHarness, workspaceId: string) {
  const scope = { workspaceId };
  const service = createMembersService({
    workspaceId,
    lifetimesFor: () => Promise.resolve({ idleSeconds: 3_600, absoluteSeconds: 86_400 }),
    verifiedSignIn: true,
    uow: createUnitOfWork(
      h.db,
      (ex) => ({
        access: createAccessRepository(ex, scope),
        members: createMembersRepository(ex, scope),
        sessions: createSessionRepository(ex),
        audit: createAuditRepository(ex, scope),
        plans: createOrgPlanRepository(ex, scope),
        planUsage: createPlanUsageRepository(ex, { counters: false }),
      }),
      { workspaceId },
    ),
    planLimits: { log: pino({ level: 'silent' }) },
  });
  return (who: Person, token: string) =>
    service.accept(who.token, token, { requestId: randomUUID(), traceId: null });
}

describe('plan limits on workspaces and members in multi mode (REQ-752)', () => {
  let owner: ApiHarness;
  let h: ApiHarness;
  let ana: Person;

  // An org Ana owns, on a plan with the given limits.
  async function org(slug: string, limits: Record<string, number>) {
    const res = await send(h, ana, '/orgs', { name: slug, slug });
    expect(res.statusCode, res.body).toBe(201);
    const made = SwitcherOrg.parse(JSON.parse(res.body));
    await owner.db
      .updateTable('org_plans')
      .set({ plan_key: 'team', limits: JSON.stringify(limits) })
      .where('org_id', '=', made.id)
      .execute();
    return { id: made.id, workspace: made.workspaces[0]?.id ?? '' };
  }

  const count = async (sql: string, params: unknown[]) =>
    (await owner.tdb.pool.query<{ n: string }>(sql, params)).rows[0]?.n;

  beforeAll(async () => {
    setTenancyMode('multi');
    owner = await startApi({ env: MULTI });
    const login = `relay_pm_${randomBytes(5).toString('hex')}`;
    const password = randomBytes(16).toString('hex');
    await owner.tdb.pool.query(
      `CREATE ROLE ${login} LOGIN PASSWORD '${password}' IN ROLE relay_api`,
    );
    const url = new URL(owner.tdb.url);
    url.username = login;
    url.password = password;
    h = await startApi({
      database: owner.tdb,
      purgeLogin: false,
      env: { ...MULTI, DATABASE_URL: url.toString() },
    });
    ana = await person(owner, 'ana@plan.example');
  });
  afterAll(async () => {
    setTenancyMode('single');
    await h.close();
    await owner.close();
  });

  it("REQ-752: the plan's last workspace is created with the warning header, the next is 409 plan_limit_reached", async () => {
    await org('plan-ws', { workspaces: 2 });
    const last = await send(h, ana, '/orgs/plan-ws/workspaces', { name: 'Ops', slug: 'ops' });
    expect(last.statusCode, last.body).toBe(201);
    expect(last.headers['relay-plan-warning']).toBe('workspaces; used=2; limit=2');
    expect(last.headers['cache-control']).toBe('private, no-store');
    expect(JSON.parse(last.body)).not.toHaveProperty('planWarning');
    const over = await send(h, ana, '/orgs/plan-ws/workspaces', { name: 'More', slug: 'more' });
    expect(over.statusCode, over.body).toBe(409);
    expect(errorOf(over.body)).toMatchObject({
      code: 'plan_limit_reached',
      details: [{ path: 'plan.limits.workspaces', message: '2 of 2 used' }],
    });
    expect(errorOf(over.body).message).toContain('allows 2 workspaces');
  });

  it('REQ-752: a refused workspace create writes nothing', async () => {
    const made = await org('plan-ws-full', { workspaces: 1 });
    const rows = () =>
      count(
        `SELECT ((SELECT count(*) FROM workspaces WHERE org_id = $1)
           + (SELECT count(*) FROM workspace_memberships m JOIN workspaces w
                ON w.id = m.workspace_id WHERE w.org_id = $1)
           + (SELECT count(*) FROM slug_redirects WHERE org_id = $1))::text AS n`,
        [made.id],
      );
    const before = await rows();
    const refused = await send(h, ana, '/orgs/plan-ws-full/workspaces', {
      name: 'Two',
      slug: 'two',
    });
    expect(refused.statusCode, refused.body).toBe(409);
    expect(errorOf(refused.body).code).toBe('plan_limit_reached');
    expect(await rows()).toBe(before);
    expect(before).toBe('2');
  });

  it('REQ-752: an invite is refused at the members limit and nothing is written', async () => {
    const made = await org('plan-invite-full', { members: 1 });
    const invites = () =>
      count(
        `SELECT ((SELECT count(*) FROM workspace_invites WHERE workspace_id = $1)
           + (SELECT count(*) FROM audit_events WHERE workspace_id = $1
                AND action = 'invite_issued'))::text AS n`,
        [made.workspace],
      );
    const res = await send(
      h,
      ana,
      '/workspace/invites',
      { email: 'late@plan.example', role: 'viewer' },
      { [WORKSPACE_HEADER]: made.workspace },
    );
    expect(res.statusCode, res.body).toBe(409);
    expect(errorOf(res.body)).toMatchObject({
      code: 'plan_limit_reached',
      details: [{ path: 'plan.limits.members', message: '1 of 1 used' }],
    });
    expect(errorOf(res.body).message).toContain('remove a member');
    expect(await invites()).toBe('0');
  });

  it("REQ-752: accepting an invite is refused once the org's members are full and writes nothing; the last seat warns", async () => {
    const made = await org('plan-join', { members: 2 });
    const issue = async (email: string) => {
      const res = await send(
        h,
        ana,
        '/workspace/invites',
        { email, role: 'viewer' },
        { [WORKSPACE_HEADER]: made.workspace },
      );
      expect(res.statusCode, res.body).toBe(201);
      return InviteCreated.parse(JSON.parse(res.body)).token;
    };
    // Both invites go out while a seat is free; only the first to accept takes it.
    const bo = await person(owner, 'bo@plan.example', 'oidc');
    const cy = await person(owner, 'cy@plan.example', 'oidc');
    const boToken = await issue(bo.email);
    const cyToken = await issue(cy.email);
    // Each issue is audited in the request's workspace, not the install's default one.
    const issued = await owner.tdb.pool.query<{ workspace_id: string }>(
      `SELECT workspace_id FROM audit_events WHERE action = 'invite_issued'
          AND workspace_id IN (SELECT id FROM workspaces WHERE org_id = $1)`,
      [made.id],
    );
    expect(issued.rows).toEqual([
      { workspace_id: made.workspace },
      { workspace_id: made.workspace },
    ]);
    const accept = acceptIn(h, made.workspace);

    const joined = await accept(bo, boToken);
    expect(joined).toEqual({
      ok: true,
      value: {
        user_id: bo.id,
        email: bo.email,
        role: 'viewer',
        planWarning: { limit: 'members', used: 2, max: 2 },
      },
    });

    const state = () =>
      count(
        `SELECT ((SELECT count(*) FROM workspace_memberships WHERE user_id = $1)
           + (SELECT count(*) FROM org_memberships WHERE user_id = $1)
           + (SELECT count(*) FROM workspace_invites WHERE email = $2)
           + (SELECT count(*) FROM audit_events WHERE workspace_id = $3
                AND action = 'invite_accepted'))::text AS n`,
        [cy.id, cy.email, made.workspace],
      );
    const before = await state();
    const refused = await accept(cy, cyToken);
    expect(refused.ok ? null : refused.error).toMatchObject({
      code: 'plan_limit_reached',
      details: [{ path: 'plan.limits.members', message: '2 of 2 used' }],
    });
    // The invite is still there to accept once a seat frees up; nothing else changed.
    expect(await state()).toBe(before);
    expect(before).toBe('2');
  });

  it('REQ-752: a member of the org taking another workspace adds no one, so a full org still admits them', async () => {
    const made = await org('plan-second-ws', { members: 2, workspaces: 5 });
    const dee = await person(owner, 'dee@plan.example', 'oidc');
    // Dee is in the org through the default workspace alone, which fills its two seats.
    await owner.db
      .insertInto('workspace_memberships')
      .values({ workspace_id: made.workspace, user_id: dee.id, role: 'viewer' })
      .execute();
    const ops = await send(h, ana, '/orgs/plan-second-ws/workspaces', { name: 'Ops', slug: 'ops' });
    expect(ops.statusCode, ops.body).toBe(201);
    const opsId = OrgWorkspace.parse(JSON.parse(ops.body)).id;
    const invite = await send(
      h,
      ana,
      '/workspace/invites',
      { email: 'stranger@plan.example', role: 'viewer' },
      { [WORKSPACE_HEADER]: opsId },
    );
    expect(invite.statusCode, invite.body).toBe(409);
    expect(errorOf(invite.body).code).toBe('plan_limit_reached');
    // An invite issued before the org filled up: Dee accepts it and stays one of two.
    await owner.db
      .updateTable('org_plans')
      .set({ limits: JSON.stringify({ members: 3, workspaces: 5 }) })
      .where('org_id', '=', made.id)
      .execute();
    const issued = await send(
      h,
      ana,
      '/workspace/invites',
      { email: dee.email, role: 'editor' },
      { [WORKSPACE_HEADER]: opsId },
    );
    expect(issued.statusCode, issued.body).toBe(201);
    await owner.db
      .updateTable('org_plans')
      .set({ limits: JSON.stringify({ members: 2, workspaces: 5 }) })
      .where('org_id', '=', made.id)
      .execute();
    const joined = await acceptIn(h, opsId)(
      dee,
      InviteCreated.parse(JSON.parse(issued.body)).token,
    );
    expect(joined).toEqual({
      ok: true,
      value: { user_id: dee.id, email: dee.email, role: 'editor' },
    });
  });

  it("REQ-752: another org's plan never holds this org's workspaces", async () => {
    await org('plan-tight', { workspaces: 1, members: 1 });
    await org('plan-roomy', { workspaces: 10, members: 10 });
    const res = await send(h, ana, '/orgs/plan-roomy/workspaces', { name: 'Ops', slug: 'ops' });
    expect(res.statusCode, res.body).toBe(201);
    expect(res.headers['relay-plan-warning']).toBeUndefined();
  });

  it("REQ-733: undoing a removal is refused once someone else has taken the member's seat", async () => {
    const made = await org('plan-undo', { members: 2 });
    const bo = await person(owner, 'undo-bo@plan.example');
    const cy = await person(owner, 'undo-cy@plan.example');
    await owner.db
      .insertInto('org_memberships')
      .values({ user_id: bo.id, org_id: made.id, role: 'member' })
      .execute();
    // Full, but nothing to undo for Cy: the undo's own answer, not the plan's.
    const nothing = await send(h, ana, `/orgs/plan-undo/members/${cy.id}/restore`);
    expect(nothing.statusCode, nothing.body).toBe(404);
    const removed = await h.app.inject({
      method: 'DELETE',
      url: `/orgs/plan-undo/members/${bo.id}`,
      headers: ana.headers,
    });
    expect(removed.statusCode, removed.body).toBe(204);
    await owner.db
      .insertInto('org_memberships')
      .values({ user_id: cy.id, org_id: made.id, role: 'member' })
      .execute();
    const full = await send(h, ana, `/orgs/plan-undo/members/${bo.id}/restore`);
    expect(full.statusCode, full.body).toBe(409);
    expect(errorOf(full.body)).toMatchObject({
      code: 'plan_limit_reached',
      details: [{ path: 'plan.limits.members', message: '2 of 2 used' }],
    });
    expect(
      await count(`SELECT count(*)::text AS n FROM org_memberships WHERE user_id = $1`, [bo.id]),
    ).toBe('0');
    await owner.db
      .updateTable('org_plans')
      .set({ limits: JSON.stringify({ members: 3 }) })
      .where('org_id', '=', made.id)
      .execute();
    const back = await send(h, ana, `/orgs/plan-undo/members/${bo.id}/restore`);
    expect(back.statusCode, back.body).toBe(200);
  });
});

describe('plan limits on workspaces and members in single mode (REQ-752)', () => {
  let h: ApiHarness;
  beforeAll(async () => {
    h = await startApi({
      env: {
        RELAY_PROFILE: 'production',
        RELAY_LOCAL_LOGIN: 'true',
        // Single mode issues invitations only with a sign-in that verifies email (REQ-435). The
        // provider is discovered at the first OIDC sign-in, which this test never starts.
        RELAY_OIDC_LOGIN: 'true',
        RELAY_OIDC_ISSUER: 'https://idp.example.test',
        RELAY_OIDC_CLIENT_ID: 'relay',
        RELAY_OIDC_CLIENT_SECRET: 'unused',
        RELAY_OIDC_REDIRECT_URL: 'http://localhost:8080/auth/oidc/callback',
      },
    });
    // Even a plan row of zeros on the install's org is never read in single mode.
    await h.tdb.pool.query(
      `UPDATE org_plans SET limits = '{"workspaces": 0, "members": 0}' WHERE org_id = $1`,
      [DEFAULT_ORG_ID],
    );
  });
  afterAll(async () => h.close());

  it('REQ-752: single mode creates workspaces and issues invites as before, with no plan header', async () => {
    const ana = await person(h, 'ana@single.example');
    await h.db
      .insertInto('org_memberships')
      .values({ user_id: ana.id, org_id: DEFAULT_ORG_ID, role: 'owner' })
      .execute();
    await h.db
      .insertInto('workspace_memberships')
      .values({ workspace_id: 'ws_default', user_id: ana.id, role: 'owner' })
      .execute();
    const slug = (
      await h.db
        .selectFrom('organizations')
        .select('slug')
        .where('id', '=', DEFAULT_ORG_ID)
        .executeTakeFirstOrThrow()
    ).slug;
    const made = await send(h, ana, `/orgs/${slug}/workspaces`, { name: 'Ops', slug: 'ops' });
    expect(made.statusCode, made.body).toBe(201);
    expect(made.headers['relay-plan-warning']).toBeUndefined();
    const invite = await send(h, ana, '/workspace/invites', {
      email: 'bo@single.example',
      role: 'viewer',
    });
    expect(invite.statusCode, invite.body).toBe(201);
  });
});
