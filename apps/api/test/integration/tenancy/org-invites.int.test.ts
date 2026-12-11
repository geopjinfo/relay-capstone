import { randomBytes, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  ErrorBody,
  InvitePreview,
  MyOrgs,
  OrgInvite,
  OrgMembers,
  SwitcherOrg,
} from '@relay/contract';
import { sql } from 'kysely';
import { createSessionRepository } from '@relay/db';
import { mintSessionToken, sessionCookie } from '../../../src/lib/session-token.js';
import { setTenancyMode } from '../../../src/tenancy/request-tenant.js';
import { startApi, type ApiHarness } from '../../support/api-harness.js';

// REQ-732 parts one and two: sending, listing, revoking, previewing and accepting org invites on a
// multi-mode api, as relay_api.
const PUBLIC_URL = 'https://relay.example.test';
const ENV = {
  RELAY_PROFILE: 'production',
  RELAY_TENANCY: 'multi',
  RELAY_DEMO_TOKEN: '',
  RELAY_DEMO_TOKEN_DISABLED: 'true',
  RELAY_LOCAL_LOGIN: 'true',
  RELAY_PUBLIC_URL: PUBLIC_URL,
};
const JSON_TYPE = { 'content-type': 'application/json' };
const codeOf = (body: string) => ErrorBody.parse(JSON.parse(body)).error.code;
let owner: ApiHarness;
let h: ApiHarness;

interface Person {
  readonly id: string;
  readonly email: string;
  readonly headers: Record<string, string>;
}

async function person(name: string | null, verified = true): Promise<Person> {
  const id = `usr_${randomUUID()}`;
  const email = `${randomUUID().slice(0, 8)}@example.com`;
  await owner.db
    .insertInto('users')
    .values({ id, email, display_name: name, email_verified_at: verified ? new Date() : null })
    .execute();
  const minted = mintSessionToken();
  await createSessionRepository(owner.db).create({
    id: `ses_${randomUUID()}`,
    tokenSha256: minted.tokenSha256,
    userId: id,
    method: 'local',
    expiresAt: new Date(Date.now() + 60_000),
    userAgent: null,
  });
  const cookie = sessionCookie(minted.token, 60).split(';')[0] ?? '';
  return { id, email, headers: { cookie, 'x-relay-csrf': '1' } };
}

const send = (who: Person, method: 'GET' | 'POST' | 'DELETE', url: string, body?: unknown) =>
  h.app.inject({
    method,
    url,
    headers: { ...who.headers, ...(body === undefined ? {} : JSON_TYPE) },
    ...(body === undefined ? {} : { payload: JSON.stringify(body) }),
  });

/** The link in the newest invite email to the address. */
async function linkTo(email: string): Promise<string> {
  const rows = await owner.db
    .selectFrom('email_outbox')
    .select('body_text')
    .where('to_address', '=', email)
    .where('template', '=', 'invite')
    .orderBy('created_at', 'desc')
    .execute();
  const token = /#\/invite\/(rly_inv_[A-Za-z0-9_-]{43})/.exec(rows[0]?.body_text ?? '')?.[1];
  if (token === undefined) throw new Error(`no invite link to ${email}`);
  return token;
}

async function mailTo(email: string) {
  return owner.db
    .selectFrom('email_outbox')
    .select(['template', 'subject', 'body_text'])
    .where('to_address', '=', email)
    .execute();
}

let ana: Person;
let mo: Person;
let stranger: Person;
let slug: string;
let defaultWs: string;
let orgId: string;

beforeAll(async () => {
  setTenancyMode('multi');
  owner = await startApi({ env: ENV });
  ana = await person('Ana Admin');
  mo = await person(null);
  stranger = await person(null);
  const login = `relay_oi_${randomBytes(5).toString('hex')}`;
  const password = randomBytes(16).toString('hex');
  await owner.tdb.pool.query(`CREATE ROLE ${login} LOGIN PASSWORD '${password}' IN ROLE relay_api`);
  const url = new URL(owner.tdb.url);
  url.username = login;
  url.password = password;
  h = await startApi({
    database: owner.tdb,
    purgeLogin: false,
    env: { ...ENV, DATABASE_URL: url.toString() },
  });
  slug = `inv-${randomUUID().slice(0, 8)}`;
  const res = await send(ana, 'POST', '/orgs', { name: 'Acme Invites', slug });
  expect(res.statusCode, res.body).toBe(201);
  const org = SwitcherOrg.parse(JSON.parse(res.body));
  defaultWs = org.workspaces[0]?.id ?? '';
  orgId = org.id;
  await owner.db
    .insertInto('org_memberships')
    .values({ user_id: mo.id, org_id: org.id, role: 'member' })
    .execute();
  // Room for everyone the tests let in; the free plan's three would fill up.
  await owner.db
    .updateTable('org_plans')
    .set({ plan_key: 'team', limits: JSON.stringify({ members: 50, workspaces: 5 }) })
    .where('org_id', '=', org.id)
    .execute();
});
afterAll(async () => {
  setTenancyMode('single');
  await h.close();
  await owner.close();
});

describe('org invites, part one (REQ-732, D-2205)', () => {
  it('REQ-732: an owner invites with an org role and workspace roles; the link goes by email only', async () => {
    const email = `${randomUUID().slice(0, 8)}@person.test`;
    const res = await send(ana, 'POST', `/orgs/${slug}/invites`, {
      email: email.toUpperCase(),
      org_role: 'admin',
      workspaces: [{ workspace_id: defaultWs, role: 'editor' }],
    });
    expect(res.statusCode, res.body).toBe(201);
    expect(res.body).not.toContain('rly_inv_');
    const invite = OrgInvite.parse(JSON.parse(res.body));
    expect(invite).toMatchObject({
      email,
      org_role: 'admin',
      workspaces: [{ workspace_id: defaultWs, role: 'editor' }],
      invited_by: 'Ana Admin',
    });
    const days = (Date.parse(invite.expires_at) - Date.parse(invite.created_at)) / 86_400_000;
    expect(Math.round(days)).toBe(7);
    const [mail] = await mailTo(email);
    expect(mail?.template).toBe('invite');
    expect(mail?.subject).toContain('Acme Invites');
    expect(mail?.body_text).toMatch(
      new RegExp(`${PUBLIC_URL}/console/#/invite/rly_inv_[A-Za-z0-9_-]{43}`),
    );
    expect(mail?.body_text).toContain('Ana Admin invited you');
    expect(mail?.body_text).not.toContain(ana.email);

    const list = OrgMembers.parse(
      JSON.parse((await send(ana, 'GET', `/orgs/${slug}/members`)).body),
    );
    expect(list.invites.map((i) => i.id)).toContain(invite.id);
  });

  it('REQ-734: creating an invite clears a personal org and audits it in the same transaction', async () => {
    const made = await send(ana, 'POST', '/orgs', { name: 'Solo Team', slug: `solo-${slug}` });
    const org = SwitcherOrg.parse(JSON.parse(made.body));
    await owner.db
      .updateTable('organizations')
      .set({ personal: true })
      .where('id', '=', org.id)
      .execute();
    const email = `${randomUUID().slice(0, 8)}@person.test`;

    const res = await send(ana, 'POST', `/orgs/${org.slug}/invites`, {
      email,
      org_role: 'member',
      workspaces: [],
    });

    expect(res.statusCode, res.body).toBe(201);
    const personal = await owner.db
      .selectFrom('organizations')
      .select('personal')
      .where('id', '=', org.id)
      .executeTakeFirstOrThrow();
    expect(personal.personal).toBe(false);
    const mine = MyOrgs.parse(JSON.parse((await send(ana, 'GET', '/me/orgs')).body));
    expect(mine.orgs.find((o) => o.id === org.id)?.personal).toBe(false);
    const audited = await owner.tdb.pool.query<{ same_tx: boolean; summary: unknown }>(
      `SELECT a.tx_id::text = i.tx_id AS same_tx, a.summary
         FROM (SELECT tx_id, summary FROM audit_events
                WHERE target_id = $1 AND action = 'org_made_team'
                ORDER BY occurred_at DESC LIMIT 1) a,
              (SELECT xmin::text AS tx_id FROM org_invites WHERE org_id = $1 AND email = $2) i`,
      [org.id, email],
    );
    expect(audited.rows[0]).toMatchObject({ same_tx: true, summary: { personal: false } });
  });

  it('REQ-732: a plain member gets 403 and a stranger 404, and neither sends mail', async () => {
    const email = `${randomUUID().slice(0, 8)}@person.test`;
    const body = { email, org_role: 'member', workspaces: [] };
    const asMember = await send(mo, 'POST', `/orgs/${slug}/invites`, body);
    expect(asMember.statusCode).toBe(403);
    const asStranger = await send(stranger, 'POST', `/orgs/${slug}/invites`, body);
    expect(asStranger.statusCode).toBe(404);
    expect(await mailTo(email)).toEqual([]);
  });

  it('REQ-732: owner is never granted, a foreign workspace is refused, and a member is already_member', async () => {
    const email = `${randomUUID().slice(0, 8)}@person.test`;
    const owned = await send(ana, 'POST', `/orgs/${slug}/invites`, {
      email,
      org_role: 'owner',
      workspaces: [],
    });
    expect(owned.statusCode).toBe(400);
    const foreign = await send(ana, 'POST', `/orgs/${slug}/invites`, {
      email,
      org_role: 'member',
      workspaces: [{ workspace_id: 'ws_not_this_org', role: 'viewer' }],
    });
    expect(foreign.statusCode).toBe(400);
    expect(codeOf(foreign.body)).toBe('invalid_request');
    const existing = await send(ana, 'POST', `/orgs/${slug}/invites`, {
      email: mo.email,
      org_role: 'member',
      workspaces: [],
    });
    expect(existing.statusCode).toBe(409);
    expect(codeOf(existing.body)).toBe('already_member');
    expect(await mailTo(email)).toEqual([]);
    expect(await mailTo(mo.email)).toEqual([]);
    // The org's refusals come before the link is issued, so they use none of the address's limit.
    const links = await owner.db
      .selectFrom('account_tokens')
      .select('id')
      .where('purpose', '=', 'invite')
      .where('email', 'in', [email, mo.email])
      .execute();
    expect(links).toEqual([]);
  });

  it('REQ-732: an org past its hourly invite count gets 409 invite_limit_reached and sends nothing', async () => {
    const res0 = await send(ana, 'POST', '/orgs', { name: 'Busy', slug: `busy-${slug}` });
    const busy = SwitcherOrg.parse(JSON.parse(res0.body));
    await owner.tdb.pool.query(
      `INSERT INTO org_invites (id, org_id, email, org_role, expires_at, revoked_at)
       SELECT 'inv_busy' || g, $1, 'busy' || g || '@person.test', 'member',
              now() + interval '7 days', now()
         FROM generate_series(1, 100) g`,
      [busy.id],
    );
    const email = `${randomUUID().slice(0, 8)}@person.test`;
    const res = await send(ana, 'POST', `/orgs/${busy.slug}/invites`, {
      email,
      org_role: 'member',
      workspaces: [],
    });
    expect(res.statusCode).toBe(409);
    expect(codeOf(res.body)).toBe('invite_limit_reached');
    expect(await mailTo(email)).toEqual([]);
  });

  it('REQ-732: inviting again replaces the open invite; revoke removes it from the list once', async () => {
    const email = `${randomUUID().slice(0, 8)}@person.test`;
    const body = { email, org_role: 'member', workspaces: [] };
    const first = OrgInvite.parse(
      JSON.parse((await send(ana, 'POST', `/orgs/${slug}/invites`, body)).body),
    );
    const second = OrgInvite.parse(
      JSON.parse((await send(ana, 'POST', `/orgs/${slug}/invites`, body)).body),
    );
    const listed = async () =>
      OrgMembers.parse(JSON.parse((await send(ana, 'GET', `/orgs/${slug}/members`)).body))
        .invites.filter((i) => i.email === email)
        .map((i) => i.id);
    expect(await listed()).toEqual([second.id]);
    expect((await send(mo, 'DELETE', `/orgs/${slug}/invites/${second.id}`)).statusCode).toBe(403);
    expect((await send(ana, 'DELETE', `/orgs/${slug}/invites/${first.id}`)).statusCode).toBe(404);
    expect((await send(ana, 'DELETE', `/orgs/${slug}/invites/${second.id}`)).statusCode).toBe(204);
    expect(await listed()).toEqual([]);
    expect((await send(ana, 'DELETE', `/orgs/${slug}/invites/${second.id}`)).statusCode).toBe(404);
  });

  it('REQ-732: one address gets at most five invite links an hour (D-2050 limits)', async () => {
    const email = `${randomUUID().slice(0, 8)}@person.test`;
    // Each spelled differently: the limit counts the address, not the text sent.
    const spelled = (i: number) =>
      email.replace(/[a-z]/g, (ch, at: number) => ((i >> (at % 6)) & 1 ? ch.toUpperCase() : ch));
    let fifth = '';
    for (let i = 0; i < 5; i += 1) {
      const res = await send(ana, 'POST', `/orgs/${slug}/invites`, {
        email: ` ${spelled(i)} `,
        org_role: 'member',
        workspaces: [],
      });
      expect(res.statusCode, res.body).toBe(201);
      fifth = OrgInvite.parse(JSON.parse(res.body)).id;
    }
    const sixth = await send(ana, 'POST', `/orgs/${slug}/invites`, {
      email: spelled(5),
      org_role: 'member',
      workspaces: [],
    });
    expect(sixth.statusCode).toBe(429);
    expect(sixth.headers['retry-after']).toBe('3600');
    expect(await mailTo(email)).toHaveLength(5);
    // The 429 comes after the sixth invite replaced the fifth; the refusal rolls that back, so
    // the fifth, whose mail went out, is still the open one.
    const open = OrgMembers.parse(
      JSON.parse((await send(ana, 'GET', `/orgs/${slug}/members`)).body),
    ).invites.filter((i) => i.email === email);
    expect(open.map((i) => i.id)).toEqual([fifth]);
    const links = await owner.db
      .selectFrom('account_tokens')
      .select('id')
      .where('purpose', '=', 'invite')
      .where('email', '=', email)
      .execute();
    expect(links).toHaveLength(5);
  });

  it('REQ-732: two orgs inviting one address at once share its last link of the hour', async () => {
    const third = SwitcherOrg.parse(
      JSON.parse((await send(ana, 'POST', '/orgs', { name: 'Third', slug: `third-${slug}` })).body),
    );
    const email = `${randomUUID().slice(0, 8)}@person.test`;
    const body = { email, org_role: 'member', workspaces: [] };
    for (let i = 0; i < 4; i += 1) {
      expect((await send(ana, 'POST', `/orgs/${slug}/invites`, body)).statusCode).toBe(201);
    }
    const both = await Promise.all([
      send(ana, 'POST', `/orgs/${slug}/invites`, body),
      send(ana, 'POST', `/orgs/${third.slug}/invites`, body),
    ]);
    expect(both.map((r) => r.statusCode).sort()).toEqual([201, 429]);
    const links = await owner.db
      .selectFrom('account_tokens')
      .select('id')
      .where('purpose', '=', 'invite')
      .where('email', '=', email)
      .execute();
    expect(links).toHaveLength(5);
  });

  it('REQ-732: the five-an-hour limit is per address across orgs, and an existing member is already_member first', async () => {
    const other = SwitcherOrg.parse(
      JSON.parse(
        (await send(ana, 'POST', '/orgs', { name: 'Second', slug: `second-${slug}` })).body,
      ),
    );
    const email = `${randomUUID().slice(0, 8)}@person.test`;
    const body = { email, org_role: 'member', workspaces: [] };
    for (let i = 0; i < 5; i += 1) {
      const at = i % 2 === 0 ? slug : other.slug;
      expect((await send(ana, 'POST', `/orgs/${at}/invites`, body)).statusCode).toBe(201);
    }
    expect((await send(ana, 'POST', `/orgs/${other.slug}/invites`, body)).statusCode).toBe(429);
    // A member's address answers already_member even while its link limit is spent.
    await owner.db
      .insertInto('users')
      .values({ id: `usr_${randomUUID()}`, email })
      .execute();
    const user = await owner.db
      .selectFrom('users')
      .select('id')
      .where('email', '=', email)
      .executeTakeFirstOrThrow();
    await owner.db
      .insertInto('org_memberships')
      .values({ user_id: user.id, org_id: other.id, role: 'member' })
      .execute();
    const member = await send(ana, 'POST', `/orgs/${other.slug}/invites`, body);
    expect(member.statusCode).toBe(409);
    expect(codeOf(member.body)).toBe('already_member');
  });
});

describe('org invites, part two: preview and accept (REQ-732, REQ-752, D-2207)', () => {
  const inviteAs = async (
    who: Person,
    orgSlug = slug,
    workspaces = [{ workspace_id: defaultWs, role: 'editor' }],
  ) => {
    const res = await send(ana, 'POST', `/orgs/${orgSlug}/invites`, {
      email: who.email,
      org_role: 'admin',
      workspaces,
    });
    expect(res.statusCode, res.body).toBe(201);
    return linkTo(who.email);
  };
  const anon = (url: string) => h.app.inject({ method: 'GET', url });

  it('REQ-732: the link previews the org, inviter and roles without a session, and says nothing for a bad one', async () => {
    const pat = await person(null);
    const link = await inviteAs(pat);
    const res = await anon(`/invites/${link}`);
    expect(res.statusCode, res.body).toBe(200);
    const preview = InvitePreview.parse(JSON.parse(res.body));
    expect(preview).toMatchObject({
      org_name: 'Acme Invites',
      invited_by: 'Ana Admin',
      email: pat.email,
      org_role: 'admin',
      workspaces: [{ role: 'editor' }],
    });
    expect(res.body).not.toContain(ana.email);
    for (const bad of [`rly_inv_${'A'.repeat(43)}`, 'not-a-token', `${link}x`]) {
      const miss = await anon(`/invites/${encodeURIComponent(bad)}`);
      expect(miss.statusCode).toBe(404);
    }
  });

  it('REQ-732: accept joins the org with the invite roles, spends the link and drops the invite', async () => {
    const pat = await person(null);
    const link = await inviteAs(pat);
    const res = await send(pat, 'POST', `/invites/${link}/accept`);
    expect(res.statusCode, res.body).toBe(204);
    const mine = MyOrgs.parse(JSON.parse((await send(pat, 'GET', '/me/orgs')).body));
    const joined = mine.orgs.find((o) => o.slug === slug);
    expect(joined?.role).toBe('admin');
    expect(joined?.workspaces.map((w) => [w.id, w.role])).toEqual([[defaultWs, 'editor']]);
    expect((await anon(`/invites/${link}`)).statusCode).toBe(404);
    expect((await send(pat, 'POST', `/invites/${link}/accept`)).statusCode).toBe(404);
    const list = OrgMembers.parse(
      JSON.parse((await send(ana, 'GET', `/orgs/${slug}/members`)).body),
    );
    expect(list.invites.map((i) => i.email)).not.toContain(pat.email);
    expect(list.members.map((m) => m.user_id)).toContain(pat.id);
  });

  it('REQ-732: accept needs a session (401) as the invited, verified email; a refusal keeps the link', async () => {
    const pat = await person(null);
    const link = await inviteAs(pat);
    const noSession = await h.app.inject({
      method: 'POST',
      url: `/invites/${link}/accept`,
      headers: { 'x-relay-csrf': '1' },
    });
    expect(noSession.statusCode).toBe(401);
    const wrong = await send(stranger, 'POST', `/invites/${link}/accept`);
    expect(wrong.statusCode).toBe(403);
    expect(codeOf(wrong.body)).toBe('forbidden');
    const unverified = await person(null, false);
    const ulink = await inviteAs(unverified);
    const notYet = await send(unverified, 'POST', `/invites/${ulink}/accept`);
    expect(notYet.statusCode).toBe(403);
    expect(codeOf(notYet.body)).toBe('email_unverified');
    // Neither refusal spent a link: both still preview, and the right person still joins.
    expect((await anon(`/invites/${ulink}`)).statusCode).toBe(200);
    expect((await anon(`/invites/${link}`)).statusCode).toBe(200);
    expect((await send(pat, 'POST', `/invites/${link}/accept`)).statusCode).toBe(204);
  });

  it('REQ-732: a revoked, replaced or expired invite kills its link, and someone already in the org is already_member', async () => {
    const dead = async (link: string) => {
      expect((await anon(`/invites/${link}`)).statusCode).toBe(404);
    };
    const members = async () =>
      OrgMembers.parse(JSON.parse((await send(ana, 'GET', `/orgs/${slug}/members`)).body));
    const rev = await person(null);
    const revLink = await inviteAs(rev);
    const revId = (await members()).invites.find((i) => i.email === rev.email)?.id ?? '';
    expect((await send(ana, 'DELETE', `/orgs/${slug}/invites/${revId}`)).statusCode).toBe(204);
    await dead(revLink);
    expect((await send(rev, 'POST', `/invites/${revLink}/accept`)).statusCode).toBe(404);
    const again = await person(null);
    const oldLink = await inviteAs(again);
    const newLink = await inviteAs(again);
    await dead(oldLink);
    expect((await send(again, 'POST', `/invites/${oldLink}/accept`)).statusCode).toBe(404);
    expect((await anon(`/invites/${newLink}`)).statusCode).toBe(200);
    const late = await person(null);
    const lateLink = await inviteAs(late);
    await sql`UPDATE org_invites SET created_at = now() - interval '8 days',
                     expires_at = now() - interval '1 second'
               WHERE email = ${late.email}`.execute(owner.db);
    await dead(lateLink);
    expect((await send(late, 'POST', `/invites/${lateLink}/accept`)).statusCode).toBe(404);
    const inside = await person(null);
    const insideLink = await inviteAs(inside);
    await owner.db
      .insertInto('org_memberships')
      .values({ user_id: inside.id, org_id: orgId, role: 'member' })
      .execute();
    const res = await send(inside, 'POST', `/invites/${insideLink}/accept`);
    expect(res.statusCode).toBe(409);
    expect(codeOf(res.body)).toBe('already_member');
  });

  it('REQ-752: an invite from a full org is 409 plan_limit_reached and sends nothing', async () => {
    const full = SwitcherOrg.parse(
      JSON.parse(
        (await send(ana, 'POST', '/orgs', { name: 'Packed', slug: `packed-${slug}` })).body,
      ),
    );
    await owner.db
      .updateTable('org_plans')
      .set({ plan_key: 'team', limits: JSON.stringify({ members: 1 }) })
      .where('org_id', '=', full.id)
      .execute();
    const pat = await person(null);
    const res = await send(ana, 'POST', `/orgs/${full.slug}/invites`, {
      email: pat.email,
      org_role: 'member',
      workspaces: [],
    });
    expect(res.statusCode, res.body).toBe(409);
    expect(codeOf(res.body)).toBe('plan_limit_reached');
    expect(await mailTo(pat.email)).toEqual([]);
    const open = await sql<{ n: number }>`SELECT count(*)::int AS n FROM org_invites
                                           WHERE org_id = ${full.id}`.execute(owner.db);
    expect(open.rows).toEqual([{ n: 0 }]);
  });

  it('REQ-752: an accept that brings the org to 80% of members answers with Relay-Plan-Warning', async () => {
    const warm = SwitcherOrg.parse(
      JSON.parse((await send(ana, 'POST', '/orgs', { name: 'Warm', slug: `warm-${slug}` })).body),
    );
    const warmWs = warm.workspaces[0]?.id ?? '';
    for (const who of [await person(null), await person(null)]) {
      await owner.db
        .insertInto('org_memberships')
        .values({ user_id: who.id, org_id: warm.id, role: 'member' })
        .execute();
    }
    await owner.db
      .updateTable('org_plans')
      .set({ plan_key: 'team', limits: JSON.stringify({ members: 5 }) })
      .where('org_id', '=', warm.id)
      .execute();
    const pat = await person(null);
    const link = await inviteAs(pat, warm.slug, [{ workspace_id: warmWs, role: 'viewer' }]);
    const res = await send(pat, 'POST', `/invites/${link}/accept`);
    expect(res.statusCode, res.body).toBe(204);
    expect(res.headers['relay-plan-warning']).toBe('members; used=4; limit=5');
  });

  it('REQ-732, REQ-752: an accept with the org at its members limit is 409 plan_limit_reached and writes nothing', async () => {
    const full = SwitcherOrg.parse(
      JSON.parse((await send(ana, 'POST', '/orgs', { name: 'Full', slug: `full-${slug}` })).body),
    );
    const fullWs = full.workspaces[0]?.id ?? '';
    const pat = await person(null);
    const link = await inviteAs(pat, full.slug, [{ workspace_id: fullWs, role: 'viewer' }]);
    await owner.db
      .updateTable('org_plans')
      .set({ plan_key: 'team', limits: JSON.stringify({ members: 1 }) })
      .where('org_id', '=', full.id)
      .execute();
    const res = await send(pat, 'POST', `/invites/${link}/accept`);
    expect(res.statusCode, res.body).toBe(409);
    expect(codeOf(res.body)).toBe('plan_limit_reached');
    const memberships = await owner.db
      .selectFrom('org_memberships')
      .select('role')
      .where('user_id', '=', pat.id)
      .execute();
    expect(memberships).toEqual([]);
    const wsRows = await owner.db
      .selectFrom('workspace_memberships')
      .select('role')
      .where('user_id', '=', pat.id)
      .execute();
    expect(wsRows).toEqual([]);
    // The invite and its link are kept.
    expect((await anon(`/invites/${link}`)).statusCode).toBe(200);
    const audit = await owner.db
      .selectFrom('audit_events')
      .select('id')
      .where('actor_id', '=', pat.id)
      .execute();
    expect(audit).toEqual([]);
  });
});

describe.each([
  ['multi mode without RELAY_PUBLIC_URL', 'multi' as const],
  ['single mode', 'single' as const],
])('org invites in %s (REQ-732, D-2205)', (_label, mode) => {
  let bare: ApiHarness;
  beforeAll(async () => {
    setTenancyMode(mode);
    const env =
      mode === 'multi'
        ? Object.fromEntries(Object.entries(ENV).filter(([k]) => k !== 'RELAY_PUBLIC_URL'))
        : { ...ENV, RELAY_TENANCY: 'single' };
    bare = await startApi({ env });
  });
  afterAll(async () => {
    setTenancyMode('single');
    await bare.close();
  });

  it('REQ-732: the invite routes answer 404, signed in or not', async () => {
    const id = `usr_${randomUUID()}`;
    await bare.db.insertInto('users').values({ id, email: 'bare@person.test' }).execute();
    const minted = mintSessionToken();
    await createSessionRepository(bare.db).create({
      id: `ses_${randomUUID()}`,
      tokenSha256: minted.tokenSha256,
      userId: id,
      method: 'local',
      expiresAt: new Date(Date.now() + 60_000),
      userAgent: null,
    });
    const signedIn = {
      cookie: sessionCookie(minted.token, 60).split(';')[0] ?? '',
      'x-relay-csrf': '1',
    };
    const me = await bare.app.inject({ method: 'GET', url: '/me/orgs', headers: signedIn });
    expect(me.statusCode, me.body).toBe(200);
    for (const headers of [{ 'x-relay-csrf': '1' }, signedIn]) {
      const created = await bare.app.inject({
        method: 'POST',
        url: `/orgs/${slug}/invites`,
        headers: { ...headers, ...JSON_TYPE },
        payload: JSON.stringify({ email: 'x@person.test', org_role: 'member', workspaces: [] }),
      });
      expect(created.statusCode).toBe(404);
      // Before the body is read, so a bad body says nothing about the route either.
      const junk = await bare.app.inject({
        method: 'POST',
        url: `/orgs/${slug}/invites`,
        headers: { ...headers, ...JSON_TYPE },
        payload: '{"broken',
      });
      expect(junk.statusCode).toBe(404);
      const revoked = await bare.app.inject({
        method: 'DELETE',
        url: `/orgs/${slug}/invites/inv_nothing`,
        headers,
      });
      expect(revoked.statusCode).toBe(404);
      const preview = await bare.app.inject({
        method: 'GET',
        url: `/invites/rly_inv_${'A'.repeat(43)}`,
        headers,
      });
      expect(preview.statusCode).toBe(404);
      const accept = await bare.app.inject({
        method: 'POST',
        url: `/invites/rly_inv_${'A'.repeat(43)}/accept`,
        headers,
      });
      expect(accept.statusCode).toBe(404);
    }
  });
});
