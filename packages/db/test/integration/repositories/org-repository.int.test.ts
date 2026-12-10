import { randomBytes } from 'node:crypto';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createOrgRepository, type OrgRepository } from '@relay/db';
import { insertWorkflow } from '../../../../../test/harness/builders.js';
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
      ('org_ben', 'Ben', 'ben-home', true), ('org_v2', 'Legacy', 'legacy', false),
      ('org_bare', 'Bare', 'bare', false);
    INSERT INTO workspaces (id, org_id, name, slug) VALUES
      ('ws_acme_ops', 'org_acme', 'Ops', 'ops'), ('ws_acme_dev', 'org_acme', 'Dev', 'dev'),
      ('ws_acme_hr', 'org_acme', 'HR', 'people'), ('ws_ana', 'org_ana', 'Home', 'home'),
      ('ws_ben', 'org_ben', 'Home', 'home'), ('ws_v2', 'org_v2', 'Main', 'main');
    INSERT INTO org_memberships (user_id, org_id, role) VALUES
      ('${ANA}', 'org_acme', 'admin'), ('${ANA}', 'org_ana', 'owner'), ('${BEN}', 'org_ben', 'owner'),
      ('${BEN}', 'org_acme', 'owner'), ('${ANA}', 'org_bare', 'member');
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
      // An org role with no workspace role in it still lists the org, with no workspaces.
      ['bare', 'member', false],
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
    expect(mine.find((o) => o.slug === 'bare')?.workspaces).toEqual([]);
  });

  it('REQ-731: remembers the last workspace a member acted in, and ignores one they are not in', async () => {
    await orgs.touchWorkspace(ANA, 'ws_acme_ops');
    await orgs.touchWorkspace(ANA, 'ws_acme_hr');
    await orgs.touchWorkspace(ANA, 'ws_ben');
    // An archived workspace is never the current one.
    await orgs.touchWorkspace(ANA, 'ws_acme_dev');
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
    expect(await orgs.slugTaken(BEN, 'org', 'acme')).toBe(true);
    expect(await orgs.slugTaken(ANA, 'org', 'fresh-name')).toBe(false);
    expect(await orgs.slugTaken(ANA, 'workspace', 'home', 'org_ana')).toBe(true);
    expect(await orgs.slugTaken(ANA, 'workspace', 'ops', 'org_ana')).toBe(false);
    expect(await orgs.slugTaken(ANA, 'workspace', 'ops', 'org_acme')).toBe(true);
  });

  it("REQ-730: another org's workspace slugs are never confirmed to someone who can't create there", async () => {
    // Ana is in neither org as an owner or admin: Ben's home org, and Bare as a plain member.
    expect(await orgs.slugTaken(ANA, 'workspace', 'home', 'org_ben')).toBe(false);
    await db.pool.query(
      `INSERT INTO workspaces (id, org_id, name, slug) VALUES ('ws_bare', 'org_bare', 'B', 'secret')`,
    );
    expect(await orgs.slugTaken(ANA, 'workspace', 'secret', 'org_bare')).toBe(false);
    expect(await orgs.slugTaken(BEN, 'workspace', 'home', 'org_ben')).toBe(true);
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
    const tooShort = 'ab';
    const tooLong = 'a'.repeat(41);
    for (const slug of ['Not A Slug', tooShort, tooLong, 'a--b', '-ab', 'ab-', 'ABC', 'a_b']) {
      const bad = db.pool.query(
        `INSERT INTO organizations (id, name, slug) VALUES ('org_bad', 'Bad', $1)`,
        [slug],
      );
      await expect(bad, slug).rejects.toThrow(/organizations_slug_check/);
    }
    const ok = await db.pool.query<{ slug: string }>(
      `INSERT INTO organizations (id, name, slug) VALUES ('org_edge', 'Edge', $1) RETURNING slug`,
      ['a'.repeat(40)],
    );
    expect(ok.rowCount).toBe(1);
    const dup = db.pool.query(
      `INSERT INTO workspaces (id, org_id, name, slug) VALUES ('ws_dup', 'org_acme', 'Dup', 'ops')`,
    );
    await expect(dup).rejects.toThrow(/workspaces_org_slug_key/);
    const made = await db.pool.query<{ slug: string }>(
      `INSERT INTO organizations (id, name) VALUES ('org_auto', 'Auto') RETURNING slug`,
    );
    expect(made.rows[0]?.slug).toMatch(/^o-[0-9a-f]{12}$/);
    const ws = await db.pool.query<{ slug: string }>(
      `INSERT INTO workspaces (id, org_id, name) VALUES ('ws_auto', 'org_auto', 'A') RETURNING slug`,
    );
    expect(ws.rows[0]?.slug).toMatch(/^w-[0-9a-f]{12}$/);
    const fixed = await db.pool.query<{ o: string; w: string }>(
      `SELECT (SELECT slug FROM organizations WHERE id = 'org_default') AS o,
              (SELECT slug FROM workspaces WHERE id = 'ws_default') AS w`,
    );
    expect(fixed.rows[0]).toEqual({ o: 'default', w: 'default' });
  });
});

describe('org and workspace changes (REQ-730)', () => {
  it('REQ-730: a new org comes with a default workspace, both owned by its maker', async () => {
    expect(
      await orgs.createOrg(BEN, {
        id: 'org_new1',
        name: 'New One',
        slug: 'new-one',
        workspaceId: 'ws_new1',
      }),
    ).toBe('done');
    const made = (await orgs.myOrgs(BEN)).find((o) => o.slug === 'new-one');
    expect(made?.role).toBe('owner');
    expect(made?.workspaces.map((w) => [w.workspaceId, w.slug, w.role])).toEqual([
      ['ws_new1', 'default', 'owner'],
    ]);
    const project = await db.pool.query(
      `SELECT 1 FROM projects WHERE workspace_id = 'ws_new1' AND is_default`,
    );
    expect(project.rowCount).toBe(1);
    expect(
      await orgs.createOrg(BEN, {
        id: 'org_new2',
        name: 'Dup',
        slug: 'new-one',
        workspaceId: 'ws_new2',
      }),
    ).toBe('slug_taken');
    const left = await db.pool.query(`SELECT 1 FROM organizations WHERE id = 'org_new2'`);
    expect(left.rowCount).toBe(0);
  });

  it('REQ-730: only org owners and admins create, rename and archive workspaces', async () => {
    // Ana is an admin of Acme and a plain member of Bare.
    expect(
      await orgs.createWorkspace(ANA, 'org_acme', {
        id: 'ws_acme_qa',
        name: 'QA',
        slug: 'qa-team',
      }),
    ).toBe('done');
    expect(
      await orgs.createWorkspace(ANA, 'org_acme', {
        id: 'ws_acme_qa2',
        name: 'QA',
        slug: 'qa-team',
      }),
    ).toBe('slug_taken');
    expect(
      await orgs.createWorkspace(ANA, 'org_bare', { id: 'ws_bare2', name: 'X', slug: 'xxx' }),
    ).toBe('denied');
    expect(
      await orgs.createWorkspace(ANA, 'org_ben', { id: 'ws_ben2', name: 'X', slug: 'xxx' }),
    ).toBe('denied');
    expect(await orgs.updateWorkspace(ANA, 'org_acme', 'qa-team', { name: 'Quality' })).toBe(
      'done',
    );
    expect(await orgs.updateWorkspace(ANA, 'org_acme', 'qa-team', { slug: 'ops' })).toBe(
      'slug_taken',
    );
    expect(await orgs.updateWorkspace(ANA, 'org_acme', 'qa-team', { archived: true })).toBe('done');
    expect(await orgs.updateWorkspace(ANA, 'org_ben', 'home', { name: 'Mine' })).toBe('denied');
    expect(await orgs.updateWorkspace(ANA, 'org_acme', 'nope', { name: 'X' })).toBe('denied');
    const rows = await orgs.workspaces(ANA, 'org_acme');
    expect(rows.find((w) => w.slug === 'qa-team')).toMatchObject({
      name: 'Quality',
      archived: true,
      members: 1,
      runsThisPeriod: 0,
    });
    expect(await orgs.updateWorkspace(ANA, 'org_acme', 'qa-team', { archived: false })).toBe(
      'done',
    );
    expect(
      (await orgs.workspaces(ANA, 'org_acme')).find((w) => w.slug === 'qa-team')?.archived,
    ).toBe(false);
  });

  it("REQ-730: an org's workspace list is for its members only, and an org rename needs an admin", async () => {
    expect(await orgs.workspaces(ANA, 'org_ben')).toEqual([]);
    expect((await orgs.workspaces(ANA, 'org_bare')).map((w) => w.slug)).toContain('secret');
    expect(await orgs.updateOrg(ANA, 'org_bare', { name: 'Mine now' })).toBe('denied');
    expect(await orgs.updateOrg(ANA, 'org_acme', { slug: 'ben-home' })).toBe('slug_taken');
    expect(await orgs.updateOrg(ANA, 'org_acme', { name: 'Acme Ltd' })).toBe('done');
    expect((await orgs.orgBySlug(ANA, 'acme'))?.name).toBe('Acme Ltd');
  });

  it('REQ-730: a new org starts on the free plan, and one account owns at most 20 orgs', async () => {
    const CAP = 'usr_org_cap';
    await db.pool.query(`INSERT INTO users (id, email) VALUES ('${CAP}', 'cap@example.com')`);
    expect(
      await orgs.createOrg(CAP, {
        id: 'org_cap0',
        name: 'Cap',
        slug: 'cap-0',
        workspaceId: 'ws_cap0',
      }),
    ).toBe('done');
    const plan = await db.pool.query(`SELECT plan_key FROM org_plans WHERE org_id = 'org_cap0'`);
    expect(plan.rows).toEqual([{ plan_key: 'free' }]);
    for (let i = 1; i < 20; i += 1) {
      await db.pool.query(
        `INSERT INTO organizations (id, name, slug) VALUES ('org_cap${String(i)}', 'Cap', 'cap-${String(i)}');
         INSERT INTO org_memberships (user_id, org_id, role) VALUES ('${CAP}', 'org_cap${String(i)}', 'owner')`,
      );
    }
    expect(
      await orgs.createOrg(CAP, {
        id: 'org_cap20',
        name: 'Cap',
        slug: 'cap-20',
        workspaceId: 'ws_cap20',
      }),
    ).toBe('limit');
    expect(
      await orgs.createOrg('usr_gone', {
        id: 'org_gone',
        name: 'Gone',
        slug: 'gone',
        workspaceId: 'ws_gone',
      }),
    ).toBe('denied');
  });

  it("REQ-730: an org's last active workspace can't be archived", async () => {
    expect(
      await orgs.createOrg(BEN, {
        id: 'org_solo',
        name: 'Solo',
        slug: 'solo',
        workspaceId: 'ws_solo',
      }),
    ).toBe('done');
    expect(await orgs.updateWorkspace(BEN, 'org_solo', 'default', { archived: true })).toBe(
      'last_active',
    );
    expect(
      await orgs.createWorkspace(BEN, 'org_solo', { id: 'ws_solo2', name: 'Two', slug: 'two' }),
    ).toBe('done');
    expect(await orgs.updateWorkspace(BEN, 'org_solo', 'default', { archived: true })).toBe('done');
    expect(await orgs.updateWorkspace(BEN, 'org_solo', 'two', { archived: true })).toBe(
      'last_active',
    );
    // Archiving one already archived changes nothing and is allowed.
    expect(await orgs.updateWorkspace(BEN, 'org_solo', 'default', { archived: true })).toBe('done');
  });

  it('REQ-730: the list counts members and only the runs started since the UTC month began', async () => {
    const wf = await insertWorkflow(db.pool, { workspaceId: 'ws_acme_ops' });
    const run = (id: string, at: string) =>
      db.pool.query(
        `INSERT INTO runs (id, workspace_id, workflow_id, definition_snapshot, status, trigger_type,
                           input, created_at)
         SELECT $1, 'ws_acme_ops', w.id, w.definition, 'queued', 'manual', '{}', ${at}
           FROM workflows w WHERE w.id = $2`,
        [id, wf],
      );
    await run('run_org_now1', 'now()');
    await run('run_org_now2', `date_trunc('month', now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC'`);
    await run(
      'run_org_old',
      `date_trunc('month', now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC' - interval '1 second'`,
    );
    const ops = (await orgs.workspaces(ANA, 'org_acme')).find((w) => w.slug === 'ops');
    expect(ops).toMatchObject({ members: 2, runsThisPeriod: 2 });
  });

  it('REQ-730: a unique clash on anything but a slug stays an error', async () => {
    await expect(
      orgs.createWorkspace(BEN, 'org_acme', { id: 'ws_acme_ops', name: 'Dup id', slug: 'dup-id' }),
    ).rejects.toThrow();
  });

  it("REQ-730: the install's default workspace is never archived", async () => {
    await db.pool.query(
      `INSERT INTO org_memberships (user_id, org_id, role) VALUES ('${ANA}', 'org_default', 'owner')
       ON CONFLICT DO NOTHING`,
    );
    await db.pool.query(
      `INSERT INTO workspaces (id, org_id, name, slug) VALUES ('ws_def2', 'org_default', 'Two', 'two')`,
    );
    expect(await orgs.updateWorkspace(ANA, 'org_default', 'default', { archived: true })).toBe(
      'default_workspace',
    );
    expect(await orgs.updateWorkspace(ANA, 'org_default', 'default', { name: 'Main' })).toBe(
      'done',
    );
  });
});
