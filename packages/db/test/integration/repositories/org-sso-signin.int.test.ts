import { randomBytes } from 'node:crypto';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createOrgSsoSignInRepository, type OrgSsoSignInRepository } from '@relay/db';
import { createTestDatabase, type TestDatabase } from '../../../../../test/harness/test-db.js';

// Through a relay_api login with no workspace set, as a sign-in runs before any tenant is known.
let db: TestDatabase;
let apiPool: pg.Pool;
let signIn: OrgSsoSignInRepository;

const SEALED = randomBytes(48);

beforeAll(async () => {
  db = await createTestDatabase();
  await db.pool.query(`
    INSERT INTO users (id, email) VALUES
      ('usr_si_owner', 'owner@acme.test'), ('usr_si_ana', 'ana@acme.test'),
      ('usr_si_off', 'off@acme.test');
    UPDATE users SET disabled_at = now() WHERE id = 'usr_si_off';
    INSERT INTO organizations (id, name, slug) VALUES
      ('org_si', 'Acme', 'acme-si'), ('org_si_bare', 'Bare', 'bare-si'),
      ('org_si_none', 'None', 'none-si');
    INSERT INTO workspaces (id, org_id, name, slug, created_at) VALUES
      ('ws_si_old', 'org_si', 'Old', 'old', now() - interval '2 days'),
      ('ws_si_main', 'org_si', 'Main', 'main', now() - interval '1 day'),
      ('ws_si_new', 'org_si', 'New', 'new', now()),
      ('ws_si_bare', 'org_si_bare', 'Bare', 'bare', now());
    UPDATE workspaces SET archived_at = now() WHERE id IN ('ws_si_old', 'ws_si_bare');
    INSERT INTO org_memberships (user_id, org_id, role) VALUES ('usr_si_owner', 'org_si', 'owner');
    INSERT INTO org_sso (org_id, issuer, client_id, client_secret_sealed, client_secret_kek, join_role)
    VALUES
      ('org_si', 'https://idp.acme.test', 'relay', '\\x${SEALED.toString('hex')}', 'kek_a', 'editor'),
      ('org_si_bare', 'https://idp.bare.test', 'relay', '\\x${SEALED.toString('hex')}', 'kek_a', 'viewer');
    INSERT INTO org_domains (org_id, domain, challenge, verified_at) VALUES
      ('org_si', 'acme.test', '${'a'.repeat(32)}', now()),
      ('org_si', 'pending.test', '${'b'.repeat(32)}', NULL),
      ('org_si_bare', 'bare.test', '${'c'.repeat(32)}', now()),
      ('org_si_none', 'none.test', '${'d'.repeat(32)}', now());
  `);
  const login = `relay_si_${randomBytes(5).toString('hex')}`;
  const password = randomBytes(16).toString('hex');
  await db.pool.query(`CREATE ROLE ${login} LOGIN PASSWORD '${password}' IN ROLE relay_api`);
  const url = new URL(db.url);
  url.username = login;
  url.password = password;
  apiPool = new pg.Pool({ connectionString: url.toString(), max: 2 });
  apiPool.on('error', () => undefined);
  signIn = createOrgSsoSignInRepository(createDb(apiPool));
});
afterAll(async () => {
  await apiPool.end();
  await db.drop();
});

async function rolesOf(userId: string) {
  const org = await db.pool.query<{ org_id: string; role: string }>(
    'SELECT org_id, role FROM org_memberships WHERE user_id = $1',
    [userId],
  );
  const ws = await db.pool.query<{ workspace_id: string; role: string }>(
    'SELECT workspace_id, role FROM workspace_memberships WHERE user_id = $1',
    [userId],
  );
  const last = await db.pool.query<{ last_workspace_id: string | null }>(
    'SELECT last_workspace_id FROM users WHERE id = $1',
    [userId],
  );
  return { org: org.rows, ws: ws.rows, last: last.rows[0]?.last_workspace_id ?? null };
}

describe('org SSO sign-in data (REQ-736 part two)', () => {
  it('REQ-736: a verified domain names its org only while that org has a provider', async () => {
    expect(await signIn.orgForDomain('ACME.test')).toBe('org_si');
    expect(await signIn.orgForDomain('pending.test')).toBeNull();
    expect(await signIn.orgForDomain('none.test')).toBeNull();
    expect(await signIn.orgForDomain('nowhere.test')).toBeNull();
    const provider = await signIn.provider('org_si');
    expect(provider).toMatchObject({ issuer: 'https://idp.acme.test', clientId: 'relay' });
    if (provider?.protocol !== 'oidc') throw new Error('expected the OIDC provider');
    expect(provider.secret.sealed.equals(SEALED)).toBe(true);
    expect(provider.secret.kekId).toBe('kek_a');
    expect(await signIn.provider('org_si_none')).toBeNull();
  });

  it('REQ-736: joining adds a plain member with the join role in the oldest active workspace, once', async () => {
    expect(await signIn.join('usr_si_ana', 'org_si', 'acme.test')).toBe('joined');
    expect(await rolesOf('usr_si_ana')).toEqual({
      org: [{ org_id: 'org_si', role: 'member' }],
      ws: [{ workspace_id: 'ws_si_main', role: 'editor' }],
      last: 'ws_si_main',
    });
    expect(await signIn.join('usr_si_ana', 'org_si', 'acme.test')).toBe('member');
    // An existing member's roles are never touched; an owner or admin is named as one.
    expect(await signIn.join('usr_si_owner', 'org_si', 'acme.test')).toBe('manager');
    expect((await rolesOf('usr_si_owner')).org).toEqual([{ org_id: 'org_si', role: 'owner' }]);
    // A plain org member who administers one of its workspaces counts as a manager too.
    await db.pool.query(
      `UPDATE workspace_memberships SET role = 'admin' WHERE user_id = 'usr_si_ana' AND workspace_id = 'ws_si_main'`,
    );
    expect(await signIn.join('usr_si_ana', 'org_si', 'acme.test')).toBe('manager');
    await db.pool.query(
      `UPDATE workspace_memberships SET role = 'editor' WHERE user_id = 'usr_si_ana' AND workspace_id = 'ws_si_main'`,
    );
  });

  it('REQ-736: no one joins through an unverified domain, another org, or an org with no active workspace', async () => {
    expect(await signIn.join('usr_si_off', 'org_si', 'pending.test')).toBe('not_configured');
    expect(await signIn.join('usr_si_off', 'org_si', 'bare.test')).toBe('not_configured');
    expect(await signIn.join('usr_si_off', 'org_si_bare', 'bare.test')).toBe('no_workspace');
    expect(await signIn.join('usr_si_off', 'org_si_none', 'none.test')).toBe('no_workspace');
    expect((await rolesOf('usr_si_off')).org).toEqual([]);
  });

  it('REQ-736: creating a person needs an email in the verified domain and a free email', async () => {
    const user = {
      id: 'usr_si_new',
      email: 'New@Acme.test',
      displayName: 'New',
      orgId: 'org_si',
      domain: 'acme.test',
    };
    expect(await signIn.createUser({ ...user, email: 'new@elsewhere.test' })).toBe(
      'not_configured',
    );
    expect(await signIn.createUser({ ...user, domain: 'pending.test' })).toBe('not_configured');
    expect(await signIn.createUser(user)).toBe('created');
    expect(await rolesOf('usr_si_new')).toEqual({
      org: [{ org_id: 'org_si', role: 'member' }],
      ws: [{ workspace_id: 'ws_si_main', role: 'editor' }],
      last: 'ws_si_main',
    });
    expect(await signIn.createUser({ ...user, id: 'usr_si_dup', email: 'NEW@acme.test' })).toBe(
      'email_taken',
    );
  });

  it('REQ-736: a join waits for an archive of its workspace, then adds no one', async () => {
    const other = await db.pool.connect();
    try {
      await other.query('BEGIN');
      await other.query(`UPDATE workspaces SET archived_at = now() WHERE id = 'ws_si_main'`);
      const joining = signIn.join('usr_si_off', 'org_si', 'acme.test');
      await new Promise((r) => setTimeout(r, 200));
      await other.query('COMMIT');
      expect(await joining).toBe('no_workspace');
    } finally {
      other.release();
    }
    expect((await rolesOf('usr_si_off')).org).toEqual([]);
    await db.pool.query(`UPDATE workspaces SET archived_at = NULL WHERE id = 'ws_si_main'`);
  });

  it('REQ-736: a join and the owner removing the domain queue instead of deadlocking', async () => {
    const owner = await db.pool.connect();
    try {
      await owner.query('BEGIN');
      expect(
        (
          await owner.query<{ r: string }>(
            `SELECT relay_remove_org_domain('usr_si_owner', 'org_si', 'acme.test') AS r`,
          )
        ).rows[0]?.r,
      ).toBe('done');
      const joining = signIn.join('usr_si_off', 'org_si', 'acme.test');
      await new Promise((r) => setTimeout(r, 200));
      await owner.query('COMMIT');
      expect(await joining).toBe('not_configured');
    } finally {
      owner.release();
    }
    expect((await rolesOf('usr_si_off')).org).toEqual([]);
  });
});

describe('org SSO enforcement data (REQ-736 part three)', () => {
  it('REQ-736: an email names its enforcing org only while the org enforces and the domain is verified', async () => {
    await db.pool.query(`
      INSERT INTO org_domains (org_id, domain, challenge, verified_at)
      VALUES ('org_si', 'enforced.test', '${'e'.repeat(32)}', now()),
             ('org_si', 'later.test', '${'f'.repeat(32)}', NULL)
      ON CONFLICT DO NOTHING;
      UPDATE org_sso SET mfa = 'idp' WHERE org_id = 'org_si';
    `);
    expect(await signIn.enforcedOrgFor('a@Enforced.test')).toBeNull();
    await db.pool.query(`UPDATE org_sso SET enforced = true WHERE org_id = 'org_si'`);
    expect(await signIn.enforcedOrgFor('a@Enforced.test')).toBe('org_si');
    expect(await signIn.enforcedOrgFor(' x@y@Enforced.test ')).toBe('org_si');
    expect(await signIn.enforcedOrgFor('a@Enforced.test@other.test')).toBeNull();
    expect(await signIn.enforcedOrgFor('a@later.test')).toBeNull();
    expect(await signIn.enforcedOrgFor('a@bare.test')).toBeNull();
    expect(await signIn.provider('org_si')).toMatchObject({ mfa: 'idp', enforced: true });
    await db.pool.query(`UPDATE org_sso SET enforced = false, mfa = 'amr' WHERE org_id = 'org_si'`);
  });
});

describe('org SAML sign-in data (REQ-737 part two)', () => {
  it("REQ-737: a SAML org's provider comes back with its IdP settings and no secret", async () => {
    const cert = '-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----';
    await db.pool.query(
      `INSERT INTO organizations (id, name, slug) VALUES ('org_si_saml', 'Saml', 'saml-si');
       INSERT INTO org_sso (org_id, protocol, saml_entry_point, saml_idp_issuer, saml_idp_certs,
                            mfa, enforced)
       VALUES ('org_si_saml', 'saml', 'https://idp.saml.test/sso', 'urn:idp:saml', $1, 'idp', true);
       INSERT INTO org_domains (org_id, domain, challenge, verified_at)
       VALUES ('org_si_saml', 'saml.test', '${'e'.repeat(32)}', now());`.replace('$1', `'${cert}'`),
    );
    expect(await signIn.orgForDomain('saml.test')).toBe('org_si_saml');
    expect(await signIn.provider('org_si_saml')).toEqual({
      protocol: 'saml',
      saml: { entryPoint: 'https://idp.saml.test/sso', idpIssuer: 'urn:idp:saml', idpCerts: cert },
      mfa: 'idp',
      enforced: true,
    });
    expect(await signIn.enforcedOrgFor('ana@saml.test')).toBe('org_si_saml');
  });
});
