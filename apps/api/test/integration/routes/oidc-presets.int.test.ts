import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  createAuditRepository,
  createUnitOfWork,
  createUserRepository,
  DEFAULT_ORG_ID,
  DEFAULT_WORKSPACE_ID,
  type WorkspaceRole,
} from '@relay/db';
import { createOidcProvider } from '../../../src/lib/oidc-client.js';
import { createArgon2Hasher } from '../../../src/lib/password.js';
import { createUserAdminService } from '../../../src/services/user-admin-service.js';
import { startApi, type ApiHarness } from '../../support/api-harness.js';
import { startMockIdp, type MockAccount, type MockIdp } from '../../support/mock-oidc.js';

const REDIRECT = 'http://localhost:8080/auth/oidc/callback';

const setCookies = (h: string | string[] | undefined): string[] =>
  h === undefined ? [] : Array.isArray(h) ? h : [h];
const pairOf = (line: string | undefined): string => {
  const pair = line?.split(';')[0];
  if (pair === undefined) throw new Error('no cookie');
  return pair;
};

async function harness(
  idp: MockIdp,
  extra: Record<string, string>,
  hostedDomain?: string,
): Promise<ApiHarness> {
  return startApi({
    env: {
      RELAY_PROFILE: 'production',
      RELAY_OIDC_LOGIN: 'true',
      RELAY_OIDC_ISSUER: idp.issuer,
      RELAY_OIDC_CLIENT_ID: idp.clientId,
      RELAY_OIDC_CLIENT_SECRET: idp.clientSecret,
      RELAY_OIDC_REDIRECT_URL: REDIRECT,
      ...extra,
    },
    ...(hostedDomain === undefined ? {} : { oidcHostedDomain: hostedDomain }),
  });
}

let seq = 0;
async function ssoUser(h: ApiHarness, role: WorkspaceRole): Promise<{ id: string; email: string }> {
  seq += 1;
  const email = `preset${String(seq)}@example.com`;
  const res = await createUserAdminService({
    uow: createUnitOfWork(h.db, (ex) => ({
      users: createUserRepository(ex),
      audit: createAuditRepository(ex),
    })),
    hasher: createArgon2Hasher(),
  }).createSsoOnly({
    email,
    displayName: null,
    orgId: DEFAULT_ORG_ID,
    orgRole: 'member',
    workspaceId: DEFAULT_WORKSPACE_ID,
    workspaceRole: role,
  });
  if (!res.ok) throw new Error(res.error.message);
  return { id: res.value.userId, email };
}

async function signIn(h: ApiHarness, idp: MockIdp, account: MockAccount) {
  const start = await h.app.inject({ method: 'GET', url: '/auth/oidc/start' });
  const [flow] = setCookies(start.headers['set-cookie']);
  const location = String(start.headers.location);
  return {
    location,
    res: await h.app.inject({
      method: 'GET',
      url: `/auth/oidc/callback?${idp.authorize(location, account)}`,
      headers: { cookie: pairOf(flow) },
    }),
  };
}

const roleOf = async (h: ApiHarness, userId: string) =>
  (
    await h.db
      .selectFrom('workspace_memberships')
      .select('role')
      .where('user_id', '=', userId)
      .executeTakeFirst()
  )?.role;

describe('OIDC group roles (REQ-472)', () => {
  let idp: MockIdp;
  let h: ApiHarness;
  beforeAll(async () => {
    idp = await startMockIdp({ redirectUri: REDIRECT });
    h = await harness(idp, {
      RELAY_OIDC_GROUP_ROLES: JSON.stringify({
        'relay-admins': 'admin',
        'relay-approvers': 'approver',
        'relay-viewers': 'viewer',
      }),
    });
  });
  afterAll(async () => {
    await h.close();
    await idp.close();
  });

  it('REQ-472: a member gets the highest role their groups map to at each sign-in, audited', async () => {
    const u = await ssoUser(h, 'viewer');
    const account = { sub: 'grp-1', email: u.email, email_verified: true };
    const first = await signIn(h, idp, {
      ...account,
      groups: ['relay-approvers', 'relay-admins', 'other', 7],
    });
    expect(first.res.headers.location).toBe('/console/');
    expect(await roleOf(h, u.id)).toBe('admin');
    // Taken out of the admin group at the provider: the next sign-in steps the role down.
    await signIn(h, idp, { sub: 'grp-1', groups: ['relay-viewers'] });
    expect(await roleOf(h, u.id)).toBe('viewer');
    const rows = await h.tdb.pool.query<{ summary: unknown }>(
      `SELECT summary FROM audit_events WHERE action = 'role_set' AND target_id = $1 ORDER BY id`,
      [u.id],
    );
    expect(rows.rows.map((r) => r.summary)).toEqual([
      { before: { role: 'viewer' }, after: { role: 'admin' }, via: 'oidc_groups' },
      { before: { role: 'admin' }, after: { role: 'viewer' }, via: 'oidc_groups' },
    ]);
  });

  it('REQ-472: no mapped group leaves the role as it is, and an owner is never changed', async () => {
    const u = await ssoUser(h, 'editor');
    await signIn(h, idp, { sub: 'grp-2', email: u.email, email_verified: true, groups: ['x'] });
    expect(await roleOf(h, u.id)).toBe('editor');
    await signIn(h, idp, { sub: 'grp-2' });
    expect(await roleOf(h, u.id)).toBe('editor');
    const owner = await ssoUser(h, 'owner');
    await signIn(h, idp, {
      sub: 'grp-3',
      email: owner.email,
      email_verified: true,
      groups: ['relay-viewers'],
    });
    expect(await roleOf(h, owner.id)).toBe('owner');
  });

  it('REQ-472: a second account refused as linked elsewhere can’t change the linked user’s role', async () => {
    const u = await ssoUser(h, 'viewer');
    const first = await signIn(h, idp, { sub: 'clash-a', email: u.email, email_verified: true });
    expect(first.res.headers.location).toBe('/console/');
    const { res } = await signIn(h, idp, {
      sub: 'clash-b',
      email: u.email,
      email_verified: true,
      groups: ['relay-admins'],
    });
    expect(res.headers.location).toBe('/console/#/sign-in?error=no_account');
    expect(await roleOf(h, u.id)).toBe('viewer');
    const sets = await h.tdb.pool.query(
      `SELECT 1 FROM audit_events WHERE action = 'role_set' AND target_id = $1`,
      [u.id],
    );
    expect(sets.rowCount).toBe(0);
  });

  it('REQ-472: groups never make someone a member of the workspace', async () => {
    seq += 1;
    const res = await createUserAdminService({
      uow: createUnitOfWork(h.db, (ex) => ({
        users: createUserRepository(ex),
        audit: createAuditRepository(ex),
      })),
      hasher: createArgon2Hasher(),
    }).createSsoOnly({
      email: `nomember${String(seq)}@example.com`,
      displayName: null,
      orgId: DEFAULT_ORG_ID,
      orgRole: 'member',
      workspaceId: DEFAULT_WORKSPACE_ID,
      workspaceRole: null,
    });
    if (!res.ok) throw new Error(res.error.message);
    await signIn(h, idp, {
      sub: 'grp-4',
      email: `nomember${String(seq)}@example.com`,
      email_verified: true,
      groups: ['relay-admins'],
    });
    expect(await roleOf(h, res.value.userId)).toBeUndefined();
  });
});

describe('OIDC group roles and refused sign-ins (REQ-472)', () => {
  let idp: MockIdp;
  let h: ApiHarness;
  beforeAll(async () => {
    idp = await startMockIdp({ redirectUri: REDIRECT });
    h = await harness(idp, {
      RELAY_REQUIRE_TOTP_FOR_ADMINS: '1',
      RELAY_OIDC_GROUP_ROLES: JSON.stringify({ 'relay-admins': 'admin' }),
    });
  });
  afterAll(async () => {
    await h.close();
    await idp.close();
  });

  const roleSets = async (userId: string) =>
    (
      await h.tdb.pool.query(
        `SELECT 1 FROM audit_events WHERE action = 'role_set' AND target_id = $1`,
        [userId],
      )
    ).rowCount;

  it('REQ-472: a group that would make someone an admin without TOTP refuses the sign-in and changes nothing', async () => {
    const u = await ssoUser(h, 'viewer');
    const { res } = await signIn(h, idp, {
      sub: 'totp-1',
      email: u.email,
      email_verified: true,
      groups: ['relay-admins'],
    });
    expect(res.headers.location).toBe('/console/#/sign-in?error=totp_enrolment_required');
    expect(await roleOf(h, u.id)).toBe('viewer');
    expect(await roleSets(u.id)).toBe(0);
  });

  it('REQ-472: with Okta and group roles the provider is asked for the groups scope', async () => {
    const base = {
      issuer: new URL(idp.issuer),
      clientId: idp.clientId,
      clientSecret: idp.clientSecret,
      redirectUrl: new URL(REDIRECT),
      allowInsecure: true,
      timeoutMs: 5_000,
      mfa: 'amr' as const,
    };
    const scopeOf = async (extra: Partial<Parameters<typeof createOidcProvider>[0]>) =>
      (await createOidcProvider({ ...base, ...extra }).begin(3_600)).url.searchParams.get('scope');
    expect(await scopeOf({ preset: 'okta', groupRoles: new Map([['g', 'admin']]) })).toBe(
      'openid email profile groups',
    );
    expect(await scopeOf({ preset: 'okta' })).toBe('openid email profile');
    expect(await scopeOf({ preset: 'entra', groupRoles: new Map([['g', 'admin']]) })).toBe(
      'openid email profile',
    );
  });
});

describe('OIDC Google Workspace domain (REQ-472)', () => {
  let idp: MockIdp;
  let h: ApiHarness;
  beforeAll(async () => {
    idp = await startMockIdp({ redirectUri: REDIRECT });
    h = await harness(idp, {}, 'acme.example');
  });
  afterAll(async () => {
    await h.close();
    await idp.close();
  });

  it('REQ-472: only an account whose hd is the Workspace domain signs in', async () => {
    const u = await ssoUser(h, 'viewer');
    const base = { email: u.email, email_verified: true };
    for (const account of [
      { sub: 'hd-none', ...base },
      { sub: 'hd-other', ...base, hd: 'gmail.com' },
    ]) {
      const { res } = await signIn(h, idp, account);
      expect(res.headers.location, account.sub).toBe('/console/#/sign-in?error=no_account');
    }
    const { res } = await signIn(h, idp, { sub: 'hd-ok', ...base, hd: 'ACME.example' });
    expect(res.headers.location).toBe('/console/');
  });
});
