import { randomBytes, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ErrorBody, OrgInvite, OrgMembers, SwitcherOrg } from '@relay/contract';
import { createSessionRepository } from '@relay/db';
import { mintSessionToken, sessionCookie } from '../../../src/lib/session-token.js';
import { setTenancyMode } from '../../../src/tenancy/request-tenant.js';
import { startApi, type ApiHarness } from '../../support/api-harness.js';

// REQ-732 part one: sending, listing and revoking org invites on a multi-mode api, as relay_api.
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

async function person(name: string | null): Promise<Person> {
  const id = `usr_${randomUUID()}`;
  const email = `${randomUUID().slice(0, 8)}@example.com`;
  await owner.db.insertInto('users').values({ id, email, display_name: name }).execute();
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
  await owner.db
    .insertInto('org_memberships')
    .values({ user_id: mo.id, org_id: org.id, role: 'member' })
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
    const body = { email, org_role: 'member', workspaces: [] };
    for (let i = 0; i < 5; i += 1) {
      expect((await send(ana, 'POST', `/orgs/${slug}/invites`, body)).statusCode).toBe(201);
    }
    const sixth = await send(ana, 'POST', `/orgs/${slug}/invites`, body);
    expect(sixth.statusCode).toBe(429);
    expect(sixth.headers['retry-after']).toBe('3600');
    expect(await mailTo(email)).toHaveLength(5);
  });
});
