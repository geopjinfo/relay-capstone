import { randomBytes } from 'node:crypto';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createAccessPolicyRepository, createDb, type AccessPolicyRepository } from '@relay/db';
import { createTestDatabase, type TestDatabase } from '../../../../../test/harness/test-db.js';

// Through a relay_api login, so every call meets the grants and row policies the api does.
let db: TestDatabase;
let apiPool: pg.Pool;
let policies: AccessPolicyRepository;

const OWNER = 'usr_ap_owner';
const ADMIN = 'usr_ap_admin';
const MEMBER = 'usr_ap_member';
const OTHER = 'usr_ap_other';
const DOMAINS = { mode: 'allowed_domains', domains: ['acme.io'], defaultRole: 'editor' } as const;

beforeAll(async () => {
  db = await createTestDatabase();
  await db.pool.query(`
    INSERT INTO users (id, email) VALUES
      ('${OWNER}', 'o@example.com'), ('${ADMIN}', 'a@example.com'),
      ('${MEMBER}', 'm@example.com'), ('${OTHER}', 'x@example.com');
    INSERT INTO organizations (id, name, slug) VALUES
      ('org_ap', 'AP', 'ap-org'), ('org_ap2', 'Other', 'ap-other');
    INSERT INTO org_memberships (user_id, org_id, role) VALUES
      ('${OWNER}', 'org_ap', 'owner'), ('${ADMIN}', 'org_ap', 'admin'),
      ('${MEMBER}', 'org_ap', 'member'), ('${OTHER}', 'org_ap2', 'owner');
  `);
  const login = `relay_ap_${randomBytes(5).toString('hex')}`;
  const password = randomBytes(16).toString('hex');
  await db.pool.query(`CREATE ROLE ${login} LOGIN PASSWORD '${password}' IN ROLE relay_api`);
  const url = new URL(db.url);
  url.username = login;
  url.password = password;
  apiPool = new pg.Pool({ connectionString: url.toString(), max: 2 });
  apiPool.on('error', () => undefined);
  policies = createAccessPolicyRepository(createDb(apiPool));
});
afterAll(async () => {
  await apiPool.end();
  await db.drop();
});

describe('org access policy (REQ-729)', () => {
  it('REQ-729: owners and admins read and set it; members and strangers are denied', async () => {
    expect(await policies.forOrg(OWNER, 'org_ap')).toBeNull();
    expect(await policies.forOrg(MEMBER, 'org_ap')).toBe('denied');
    expect(await policies.forOrg(OTHER, 'org_ap')).toBe('denied');
    expect(await policies.setForOrg(MEMBER, 'org_ap', DOMAINS)).toBe('denied');
    expect(await policies.setForOrg(OTHER, 'org_ap', DOMAINS)).toBe('denied');
    expect(await policies.setForOrg(ADMIN, 'org_ap', DOMAINS)).toBe('done');
    expect(await policies.forOrg(OWNER, 'org_ap')).toMatchObject({
      mode: 'allowed_domains',
      domains: ['acme.io'],
      defaultRole: 'editor',
    });
    expect(
      await policies.setForOrg(OWNER, 'org_ap', {
        mode: 'invite_only',
        domains: [],
        defaultRole: 'viewer',
      }),
    ).toBe('done');
    const row = await db.pool.query<{ mode: string; updated_by: string }>(
      `SELECT mode, updated_by FROM access_policies WHERE org_id = 'org_ap'`,
    );
    expect(row.rows).toEqual([{ mode: 'invite_only', updated_by: OWNER }]);
    expect(await policies.forOrg(OTHER, 'org_ap2')).toBeNull();
  });

  it("REQ-729: an org can't be open to anyone, even from a row single mode left", async () => {
    const anyone = { mode: 'anyone', domains: [], defaultRole: 'viewer' } as const;
    expect(await policies.setForOrg(OWNER, 'org_ap', anyone)).toBe('invalid');
    expect(await policies.setForOrg(MEMBER, 'org_ap', anyone)).toBe('denied');
    await db.pool.query(`UPDATE access_policies SET mode = 'anyone' WHERE org_id = 'org_ap'`);
    expect(await policies.forOrg(OWNER, 'org_ap')).toMatchObject({ mode: 'invite_only' });
  });

  it('REQ-729: the api role reads and writes the table only through the functions', async () => {
    await expect(apiPool.query('SELECT * FROM access_policies')).rejects.toMatchObject({
      code: '42501',
    });
  });

  it('REQ-729: the table refuses an allowed_domains policy with no domain', async () => {
    await expect(
      db.pool.query(
        `INSERT INTO access_policies (org_id, mode, domains) VALUES ('org_ap2', 'allowed_domains', '[]')`,
      ),
    ).rejects.toMatchObject({ code: '23514' });
    await expect(
      db.pool.query(
        `INSERT INTO access_policies (org_id, mode, domains) VALUES ('org_ap2', 'everyone', '[]')`,
      ),
    ).rejects.toMatchObject({ code: '23514' });
  });

  it('REQ-729: the install policy lives on the default org and records who set it', async () => {
    expect(await policies.install()).toBeNull();
    await policies.setInstall(OWNER, { mode: 'anyone', domains: [], defaultRole: 'viewer' });
    expect(await policies.install()).toMatchObject({ mode: 'anyone', domains: [] });
    await policies.setInstall(null, DOMAINS);
    expect(await policies.install()).toMatchObject({
      mode: 'allowed_domains',
      domains: ['acme.io'],
    });
    const row = await db.pool.query<{ updated_by: string | null }>(
      `SELECT updated_by FROM access_policies WHERE org_id = 'org_default'`,
    );
    expect(row.rows).toEqual([{ updated_by: null }]);
  });
});
