import { randomBytes } from 'node:crypto';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createOrgRepository, type OrgRepository } from '@relay/db';
import { createTestDatabase, type TestDatabase } from '../../../../../test/harness/test-db.js';

// Through a relay_api login, so each read meets the row policies as the api does (REQ-730).
let db: TestDatabase;
let apiPool: pg.Pool;
let orgs: OrgRepository;

const ANA = 'usr_org_ana';
const BEN = 'usr_org_ben';

beforeAll(async () => {
  db = await createTestDatabase();
  await db.pool.query(`
    INSERT INTO users (id, email) VALUES ('${ANA}', 'ana@example.com'), ('${BEN}', 'ben@example.com');
    INSERT INTO organizations (id, name, slug, personal) VALUES
      ('org_acme', 'Acme', 'acme', false), ('org_ana', 'Ana', 'ana-home', true),
      ('org_ben', 'Ben', 'ben-home', true), ('org_v2', 'Legacy', 'legacy', false);
    INSERT INTO workspaces (id, org_id, name, slug) VALUES
      ('ws_acme_ops', 'org_acme', 'Ops', 'ops'), ('ws_acme_dev', 'org_acme', 'Dev', 'dev'),
      ('ws_acme_hr', 'org_acme', 'HR', 'people'), ('ws_ana', 'org_ana', 'Home', 'home'),
      ('ws_ben', 'org_ben', 'Home', 'home'), ('ws_v2', 'org_v2', 'Main', 'main');
    INSERT INTO org_memberships (user_id, org_id, role) VALUES
      ('${ANA}', 'org_acme', 'admin'), ('${ANA}', 'org_ana', 'owner'), ('${BEN}', 'org_ben', 'owner'),
      ('${BEN}', 'org_acme', 'owner');
    INSERT INTO workspace_memberships (workspace_id, user_id, role) VALUES
      ('ws_acme_ops', '${ANA}', 'editor'), ('ws_acme_dev', '${ANA}', 'owner'),
      ('ws_ana', '${ANA}', 'owner'), ('ws_ben', '${BEN}', 'owner'), ('ws_acme_hr', '${BEN}', 'owner'),
      ('ws_acme_ops', '${BEN}', 'owner'), ('ws_acme_dev', '${BEN}', 'viewer'),
      ('ws_v2', '${ANA}', 'viewer');
    UPDATE workspaces SET archived_at = now() WHERE id = 'ws_acme_dev';
  `);
  const login = `relay_orgs_${randomBytes(5).toString('hex')}`;
  const password = randomBytes(16).toString('hex');
  await db.pool.query(`CREATE ROLE ${login} LOGIN PASSWORD '${password}' IN ROLE relay_api`);
  const url = new URL(db.url);
  url.username = login;
  url.password = password;
  apiPool = new pg.Pool({ connectionString: url.toString(), max: 2 });
  orgs = createOrgRepository(createDb(apiPool));
});
afterAll(async () => {
  await apiPool.end();
  await db.drop();
});

describe('org repository (REQ-730, REQ-731)', () => {
  it("REQ-731: lists a user's orgs with their roles and only the workspaces they hold a role in", async () => {
    const mine = await orgs.myOrgs(ANA);
    expect(mine.map((o) => [o.slug, o.role, o.personal])).toEqual([
      ['acme', 'admin', false],
      ['ana-home', 'owner', true],
      // A v2 workspace invite made no org membership; that org reads as a plain membership.
      ['legacy', 'member', false],
    ]);
    const acme = mine[0];
    expect(acme?.workspaces.map((w) => [w.slug, w.role, w.archived])).toEqual([
      ['dev', 'owner', true],
      ['ops', 'editor', false],
    ]);
    // Ben's own org and the workspace Ana holds no role in never show.
    expect(JSON.stringify(mine)).not.toContain('ben-home');
    expect(JSON.stringify(mine)).not.toContain('ws_acme_hr');
  });

  it('REQ-731: remembers the last workspace a member acted in, and ignores one they are not in', async () => {
    await orgs.touchWorkspace(ANA, 'ws_acme_ops');
    await orgs.touchWorkspace(ANA, 'ws_acme_hr');
    await orgs.touchWorkspace(ANA, 'ws_ben');
    const last = (await orgs.myOrgs(ANA))
      .flatMap((o) => o.workspaces)
      .filter((w) => w.lastUsed)
      .map((w) => w.workspaceId);
    expect(last).toEqual(['ws_acme_ops']);
  });

  it("REQ-730: a slug opens an org only for its org members; anyone else's slug reads as missing", async () => {
    expect(await orgs.orgBySlug(ANA, 'acme')).toEqual({
      orgId: 'org_acme',
      slug: 'acme',
      name: 'Acme',
      role: 'admin',
      personal: false,
    });
    expect(await orgs.orgBySlug(ANA, 'ben-home')).toBeNull();
    expect(await orgs.orgBySlug(ANA, 'nobody')).toBeNull();
    // Workspace access alone isn't an org role.
    expect(await orgs.orgBySlug(ANA, 'legacy')).toBeNull();
  });

  it('REQ-730: an org slug is taken install-wide and a workspace slug only within its org', async () => {
    expect(await orgs.slugTaken('org', 'acme')).toBe(true);
    expect(await orgs.slugTaken('org', 'fresh-name')).toBe(false);
    expect(await orgs.slugTaken('workspace', 'home', 'org_ana')).toBe(true);
    expect(await orgs.slugTaken('workspace', 'ops', 'org_ana')).toBe(false);
  });

  it('REQ-730: the api role still reads only the org of the workspace it acts in', async () => {
    const client = await apiPool.connect();
    try {
      await client.query('BEGIN');
      await client.query(`SELECT set_config('relay.workspace_id', 'ws_ana', true)`);
      const seen = await client.query<{ id: string }>('SELECT id FROM organizations ORDER BY id');
      expect(seen.rows.map((r) => r.id)).toEqual(['org_ana']);
      await client.query('ROLLBACK');
    } finally {
      client.release();
    }
  });

  it('REQ-730: slugs keep their shape and stay unique; an insert without one gets a valid slug', async () => {
    const bad = db.pool.query(
      `INSERT INTO organizations (id, name, slug) VALUES ('org_bad', 'Bad', 'Not A Slug')`,
    );
    await expect(bad).rejects.toThrow(/organizations_slug_check/);
    const dup = db.pool.query(
      `INSERT INTO workspaces (id, org_id, name, slug) VALUES ('ws_dup', 'org_acme', 'Dup', 'ops')`,
    );
    await expect(dup).rejects.toThrow(/workspaces_org_slug_key/);
    const made = await db.pool.query<{ slug: string }>(
      `INSERT INTO organizations (id, name) VALUES ('org_auto', 'Auto') RETURNING slug`,
    );
    expect(made.rows[0]?.slug).toMatch(/^o-[0-9a-f]{12}$/);
    const fixed = await db.pool.query<{ o: string; w: string }>(
      `SELECT (SELECT slug FROM organizations WHERE id = 'org_default') AS o,
              (SELECT slug FROM workspaces WHERE id = 'ws_default') AS w`,
    );
    expect(fixed.rows[0]).toEqual({ o: 'default', w: 'default' });
  });
});
