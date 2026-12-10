import { randomBytes } from 'node:crypto';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createOrgSsoRepository, type OrgSsoRepository } from '@relay/db';
import { createTestDatabase, type TestDatabase } from '../../../../../test/harness/test-db.js';

// Through a relay_api login, so every call meets the grants and row policies the api does.
let db: TestDatabase;
let apiPool: pg.Pool;
let sso: OrgSsoRepository;

const OWNER = 'usr_sso_owner';
const ADMIN = 'usr_sso_admin';
const OTHER = 'usr_sso_other';
const SECRET = { sealed: randomBytes(48), kekId: 'kek_test' };
const challenge = (): string => randomBytes(24).toString('base64url');
const settings = {
  issuer: 'https://idp.example.com',
  clientId: 'relay',
  secret: SECRET,
  joinRole: 'viewer' as const,
  mfa: 'amr' as const,
};

beforeAll(async () => {
  db = await createTestDatabase();
  await db.pool.query(`
    INSERT INTO users (id, email) VALUES
      ('${OWNER}', 'o@example.com'), ('${ADMIN}', 'a@example.com'), ('${OTHER}', 'x@example.com');
    INSERT INTO organizations (id, name, slug) VALUES
      ('org_sso', 'SSO', 'sso-org'), ('org_sso2', 'Other', 'sso-other');
    INSERT INTO org_memberships (user_id, org_id, role) VALUES
      ('${OWNER}', 'org_sso', 'owner'), ('${ADMIN}', 'org_sso', 'admin'),
      ('${OTHER}', 'org_sso2', 'owner');
  `);
  const login = `relay_sso_${randomBytes(5).toString('hex')}`;
  const password = randomBytes(16).toString('hex');
  await db.pool.query(`CREATE ROLE ${login} LOGIN PASSWORD '${password}' IN ROLE relay_api`);
  const url = new URL(db.url);
  url.username = login;
  url.password = password;
  apiPool = new pg.Pool({ connectionString: url.toString(), max: 2 });
  apiPool.on('error', () => undefined);
  sso = createOrgSsoRepository(createDb(apiPool));
});
afterAll(async () => {
  await apiPool.end();
  await db.drop();
});

describe('org SSO settings (REQ-736)', () => {
  it('REQ-736: only the owner sets the provider; owners and admins read it without the secret', async () => {
    expect(await sso.putSso(ADMIN, 'org_sso', settings)).toBe('denied');
    expect(await sso.putSso(OTHER, 'org_sso', settings)).toBe('denied');
    expect(await sso.putSso(OWNER, 'org_sso', { ...settings, secret: null })).toBe(
      'secret_required',
    );
    expect(await sso.putSso(OWNER, 'org_sso', settings)).toBe('done');
    expect(await sso.sso(ADMIN, 'org_sso')).toMatchObject({
      issuer: 'https://idp.example.com',
      clientId: 'relay',
      joinRole: 'viewer',
      mfa: 'amr',
      enforced: false,
    });
    expect(await sso.sso(OTHER, 'org_sso')).toBeNull();
    // A later change without a secret keeps the sealed one.
    expect(
      await sso.putSso(OWNER, 'org_sso', { ...settings, clientId: 'relay-2', secret: null }),
    ).toBe('done');
    const stored = await db.pool.query<{ client_id: string; client_secret_sealed: Buffer }>(
      `SELECT client_id, client_secret_sealed FROM org_sso WHERE org_id = 'org_sso'`,
    );
    expect(stored.rows[0]?.client_id).toBe('relay-2');
    expect(stored.rows[0]?.client_secret_sealed.equals(SECRET.sealed)).toBe(true);
  });

  it('REQ-736: the api role reads neither table directly', async () => {
    await expect(apiPool.query('SELECT * FROM org_sso')).rejects.toMatchObject({ code: '42501' });
    await expect(apiPool.query('SELECT * FROM org_domains')).rejects.toMatchObject({
      code: '42501',
    });
  });

  it('REQ-736: a domain is verified only with its current challenge, and only one org can own it', async () => {
    const first = challenge();
    expect(await sso.addDomain(ADMIN, 'org_sso', 'acme.example', first)).toBe('denied');
    expect(await sso.addDomain(OWNER, 'org_sso', 'acme.example', first)).toBe('done');
    expect(await sso.addDomain(OTHER, 'org_sso2', 'acme.example', challenge())).toBe('done');
    // Re-issuing replaces the challenge, so a record for the old one no longer verifies.
    const second = challenge();
    expect(await sso.addDomain(OWNER, 'org_sso', 'acme.example', second)).toBe('done');
    expect(await sso.verifyDomain(OWNER, 'org_sso', 'acme.example', first)).toBe('not_found');
    expect(await sso.verifyDomain(OWNER, 'org_sso', 'acme.example', second)).toBe('done');
    const mine = await sso.domains(ADMIN, 'org_sso');
    expect(mine.map((d) => [d.domain, d.challenge, d.verifiedAt instanceof Date])).toEqual([
      ['acme.example', second, true],
    ]);
    expect(await sso.domains(OTHER, 'org_sso')).toEqual([]);
    const theirs = (await sso.domains(OTHER, 'org_sso2'))[0];
    if (theirs === undefined) throw new Error('missing claim');
    expect(await sso.verifyDomain(OTHER, 'org_sso2', 'acme.example', theirs.challenge)).toBe(
      'taken',
    );
    expect(await sso.addDomain(OTHER, 'org_sso2', 'acme.example', challenge())).toBe('taken');
    expect(await sso.addDomain(OWNER, 'org_sso', 'acme.example', challenge())).toBe('verified');
  });

  it('REQ-736: owners and admins see each owner with what they have for signing in; others see none', async () => {
    expect(await sso.breakGlass(OTHER, 'org_sso')).toEqual([]);
    const before = await sso.breakGlass(ADMIN, 'org_sso');
    expect(before).toEqual([
      {
        userId: OWNER,
        email: 'o@example.com',
        displayName: null,
        hasPassword: false,
        hasTotp: false,
        ready: false,
      },
    ]);
  });

  it('REQ-736: enforcing needs a provider and a verified domain, and ends with the last verified domain', async () => {
    expect(await sso.enforce(OTHER, 'org_sso2', true)).toBe('not_configured');
    expect(await sso.putSso(OTHER, 'org_sso2', settings)).toBe('done');
    expect(await sso.enforce(OTHER, 'org_sso2', true)).toBe('no_verified_domain');
    expect(await sso.enforce(ADMIN, 'org_sso', true)).toBe('denied');
    // No owner could sign in without the provider yet (D-2402).
    expect(await sso.enforce(OWNER, 'org_sso', true)).toBe('no_break_glass');
    await db.pool.query(
      `UPDATE users SET email_verified_at = now() WHERE id = '${OWNER}';
       INSERT INTO user_credentials (user_id, password_hash, totp_secret)
       VALUES ('${OWNER}', '$argon2id$v=19$x', '\\x0101010101010101010101010101010101010101')`,
    );
    expect(await sso.enforce(OWNER, 'org_sso', true)).toBe('done');
    expect((await sso.breakGlass(OWNER, 'org_sso'))[0]).toMatchObject({
      hasPassword: true,
      hasTotp: true,
      ready: true,
    });
    expect((await sso.sso(OWNER, 'org_sso'))?.enforced).toBe(true);
    expect(await sso.removeDomain(OWNER, 'org_sso', 'nope.example')).toBe('not_found');
    expect(await sso.removeDomain(OWNER, 'org_sso', 'acme.example')).toBe('done');
    expect((await sso.sso(OWNER, 'org_sso'))?.enforced).toBe(false);
  });

  it('REQ-736: an org holds at most 20 domains, and removing the provider is owner only', async () => {
    for (let i = 0; i < 20; i += 1) {
      expect(await sso.addDomain(OWNER, 'org_sso', `d${String(i)}.example`, challenge())).toBe(
        'done',
      );
    }
    expect(await sso.addDomain(OWNER, 'org_sso', 'd20.example', challenge())).toBe('limit');
    // Re-issuing a challenge for a claimed domain is not a new domain.
    expect(await sso.addDomain(OWNER, 'org_sso', 'd0.example', challenge())).toBe('done');
    expect(await sso.deleteSso(ADMIN, 'org_sso')).toBe('denied');
    expect(await sso.deleteSso(OWNER, 'org_sso')).toBe('done');
    expect(await sso.deleteSso(OWNER, 'org_sso')).toBe('not_configured');
    expect(await sso.sso(OWNER, 'org_sso')).toBeNull();
  });

  it('REQ-736: a malformed domain or issuer never reaches a row', async () => {
    await expect(
      sso.addDomain(OTHER, 'org_sso2', 'Not A Domain', challenge()),
    ).rejects.toMatchObject({ code: '23514' });
    await expect(
      sso.putSso(OTHER, 'org_sso2', { ...settings, issuer: 'http://idp.example.com' }),
    ).rejects.toMatchObject({ code: '23514' });
  });
});

describe('org SAML settings (REQ-737 part two)', () => {
  const CERT = '-----BEGIN PUBLIC KEY-----\nMIIB\n-----END PUBLIC KEY-----';
  const saml = {
    entryPoint: 'https://idp.example.com/saml/sso',
    idpIssuer: 'http://www.okta.com/exk1',
    idpCerts: CERT,
    joinRole: 'editor' as const,
    mfa: 'idp' as const,
  };

  beforeAll(async () => {
    await db.pool.query(`
      INSERT INTO organizations (id, name, slug) VALUES ('org_saml', 'SAML', 'saml-org');
      INSERT INTO org_memberships (user_id, org_id, role) VALUES
        ('${OWNER}', 'org_saml', 'owner'), ('${ADMIN}', 'org_saml', 'admin');
    `);
  });

  it('REQ-737: the owner moves the org between OIDC and SAML, and a SAML row holds no secret', async () => {
    expect(await sso.putSaml(ADMIN, 'org_saml', saml)).toBe('denied');
    expect(await sso.putSso(OWNER, 'org_saml', settings)).toBe('done');
    await db.pool.query(`UPDATE org_sso SET enforced = true WHERE org_id = 'org_saml'`);
    expect(await sso.putSaml(OWNER, 'org_saml', saml)).toBe('done');
    expect(await sso.sso(ADMIN, 'org_saml')).toMatchObject({
      protocol: 'saml',
      issuer: null,
      clientId: null,
      saml: { entryPoint: saml.entryPoint, idpIssuer: saml.idpIssuer, idpCerts: CERT },
      joinRole: 'editor',
      mfa: 'idp',
      enforced: true,
    });
    const stored = await db.pool.query<{ secret: Buffer | null; kek: string | null }>(
      `SELECT client_secret_sealed AS secret, client_secret_kek AS kek FROM org_sso
        WHERE org_id = 'org_saml'`,
    );
    expect(stored.rows[0]).toEqual({ secret: null, kek: null });
    // Back to OIDC: there is no stored secret to keep.
    expect(await sso.putSso(OWNER, 'org_saml', { ...settings, secret: null })).toBe(
      'secret_required',
    );
    expect(await sso.putSso(OWNER, 'org_saml', settings)).toBe('done');
    expect(await sso.sso(OWNER, 'org_saml')).toMatchObject({
      protocol: 'oidc',
      issuer: settings.issuer,
      saml: null,
      enforced: true,
    });
  });

  it("REQ-737: a row never mixes the two protocols' fields, and a SAML sign-in URL must be https", async () => {
    await expect(
      db.pool.query(`UPDATE org_sso SET saml_idp_issuer = 'x' WHERE org_id = 'org_saml'`),
    ).rejects.toMatchObject({ code: '23514' });
    await expect(
      db.pool.query(`UPDATE org_sso SET protocol = 'saml' WHERE org_id = 'org_saml'`),
    ).rejects.toMatchObject({ code: '23514' });
    await expect(
      sso.putSaml(OWNER, 'org_saml', { ...saml, entryPoint: 'http://idp.example.com/sso' }),
    ).rejects.toMatchObject({ code: '23514' });
    await expect(
      sso.putSaml(OWNER, 'org_saml', { ...saml, idpCerts: 'not a pem' }),
    ).rejects.toMatchObject({ code: '23514' });
  });
});

describe('break-glass readiness (REQ-736 part four)', () => {
  it("REQ-736: an owner whose own email another org enforces isn't ready, unless they own that org too", async () => {
    const C = 'usr_bg_contractor';
    await db.pool.query(
      `INSERT INTO users (id, email, email_verified_at) VALUES ('${C}', 'C@Contract.Example', now());
       INSERT INTO user_credentials (user_id, password_hash, totp_secret)
       VALUES ('${C}', '$argon2id$v=19$x', '\\x0202020202020202020202020202020202020202');
       INSERT INTO organizations (id, name, slug) VALUES
         ('org_bg', 'BG', 'bg-org'), ('org_bg2', 'Contractor', 'bg-contractor');
       INSERT INTO org_memberships (user_id, org_id, role) VALUES
         ('${C}', 'org_bg', 'owner'), ('${C}', 'org_bg2', 'member');`,
    );
    const ready = async () => (await sso.breakGlass(C, 'org_bg')).map((o) => o.ready);
    expect(await ready()).toEqual([true]);
    await db.pool.query(
      `INSERT INTO org_sso (org_id, issuer, client_id, client_secret_sealed, client_secret_kek, enforced)
       VALUES ('org_bg2', 'https://idp.example.com', 'relay', $1, 'kek_test', true)`,
      [SECRET.sealed],
    );
    await db.pool.query(
      `INSERT INTO org_domains (org_id, domain, challenge, verified_at)
       VALUES ('org_bg2', 'contract.example', $1, now())`,
      [challenge()],
    );
    expect(await ready()).toEqual([false]);
    await db.pool.query(
      `UPDATE org_memberships SET role = 'owner' WHERE user_id = '${C}' AND org_id = 'org_bg2'`,
    );
    expect(await ready()).toEqual([true]);
    // Also needs a verified email and an account that isn't disabled.
    await db.pool.query(`UPDATE users SET email_verified_at = NULL WHERE id = '${C}'`);
    expect(await ready()).toEqual([false]);
    await db.pool.query(
      `UPDATE users SET email_verified_at = now(), disabled_at = now() WHERE id = '${C}'`,
    );
    expect(await ready()).toEqual([false]);
  });
});
