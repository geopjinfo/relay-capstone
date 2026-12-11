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
  apiPool.on('error', () => undefined);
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

describe('org members (REQ-733)', () => {
  const OWN = 'usr_m_own';
  const ADM = 'usr_m_adm';
  const MEM = 'usr_m_mem';
  const OUT = 'usr_m_out';
  beforeAll(async () => {
    await db.pool.query(`
      INSERT INTO users (id, email, display_name) VALUES
        ('${OWN}', 'own@example.com', 'Owen'), ('${ADM}', 'adm@example.com', NULL),
        ('${MEM}', 'mem@example.com', 'Mia'), ('${OUT}', 'out@example.com', NULL);
      INSERT INTO organizations (id, name, slug) VALUES ('org_m', 'Team', 'team-m'),
        ('org_m2', 'Other', 'other-m');
      INSERT INTO workspaces (id, org_id, name, slug) VALUES
        ('ws_m_a', 'org_m', 'A', 'aaa'), ('ws_m_b', 'org_m', 'B', 'bbb'),
        ('ws_m_x', 'org_m2', 'X', 'xxx');
      INSERT INTO org_memberships (user_id, org_id, role) VALUES
        ('${OWN}', 'org_m', 'owner'), ('${ADM}', 'org_m', 'admin'), ('${MEM}', 'org_m', 'member'),
        ('${OUT}', 'org_m2', 'owner');
      INSERT INTO workspace_memberships (workspace_id, user_id, role) VALUES
        ('ws_m_a', '${OWN}', 'owner'), ('ws_m_a', '${MEM}', 'editor'),
        ('ws_m_b', '${MEM}', 'owner'), ('ws_m_b', '${ADM}', 'admin'),
        ('ws_m_x', '${OUT}', 'owner');
    `);
  });

  it('REQ-733: owners and admins list every member with org and workspace roles; others see nothing', async () => {
    const rows = await orgs.members(ADM, 'org_m');
    expect(rows.map((r) => [r.email, r.orgRole, r.totpEnabled])).toEqual([
      ['adm@example.com', 'admin', false],
      ['mem@example.com', 'member', false],
      ['own@example.com', 'owner', false],
    ]);
    expect(rows.find((r) => r.userId === MEM)?.workspaces).toEqual([
      { workspaceId: 'ws_m_a', role: 'editor' },
      { workspaceId: 'ws_m_b', role: 'owner' },
    ]);
    expect(await orgs.members(MEM, 'org_m')).toEqual([]);
    expect(await orgs.members(OUT, 'org_m')).toEqual([]);
  });

  it("REQ-733: an admin changes another member's org and workspace roles, never the owner's or their own", async () => {
    expect(await orgs.updateMember(ADM, 'org_m', MEM, { orgRole: 'admin' })).toBe('done');
    expect(await orgs.updateMember(ADM, 'org_m', OWN, { orgRole: 'member' })).toBe('protected');
    expect(await orgs.updateMember(ADM, 'org_m', ADM, { orgRole: 'member' })).toBe('protected');
    expect(await orgs.updateMember(ADM, 'org_m', OUT, { orgRole: 'member' })).toBe('not_member');
    expect(await orgs.updateMember(OUT, 'org_m', MEM, { orgRole: 'member' })).toBe('denied');
    expect(
      await orgs.updateMember(ADM, 'org_m', MEM, {
        workspaces: [{ workspaceId: 'ws_m_x', role: 'viewer' }],
      }),
    ).toBe('invalid_workspace');
    // Dropping B would leave it with no owner.
    expect(
      await orgs.updateMember(ADM, 'org_m', MEM, {
        orgRole: 'member',
        workspaces: [{ workspaceId: 'ws_m_a', role: 'viewer' }],
      }),
    ).toBe('last_owner');
    expect((await orgs.members(ADM, 'org_m')).find((r) => r.userId === MEM)).toMatchObject({
      orgRole: 'admin',
      workspaces: [
        { workspaceId: 'ws_m_a', role: 'editor' },
        { workspaceId: 'ws_m_b', role: 'owner' },
      ],
    });
    expect(
      await orgs.updateMember(ADM, 'org_m', MEM, {
        orgRole: 'member',
        workspaces: [
          { workspaceId: 'ws_m_a', role: 'viewer' },
          { workspaceId: 'ws_m_b', role: 'owner' },
        ],
      }),
    ).toBe('done');
    expect((await orgs.members(ADM, 'org_m')).find((r) => r.userId === MEM)).toMatchObject({
      orgRole: 'member',
      workspaces: [
        { workspaceId: 'ws_m_a', role: 'viewer' },
        { workspaceId: 'ws_m_b', role: 'owner' },
      ],
    });
  });

  it('REQ-733: removing a member drops their workspace roles and keys; one who owns a workspace alone is refused until it has another owner', async () => {
    await db.pool.query(
      `INSERT INTO api_keys (id, workspace_id, name, prefix, secret_sha256, scopes, created_by_user_id)
       VALUES ('key_m_1', 'ws_m_b', 'k', 'rly_test_memkey01', decode(repeat('02', 32), 'hex'),
               '{workflows:read}', '${MEM}');
       UPDATE users SET last_workspace_id = 'ws_m_b' WHERE id = '${MEM}'`,
    );
    expect(await orgs.removeMember(MEM, 'org_m', ADM)).toBe('denied');
    expect(await orgs.removeMember(ADM, 'org_m', OWN)).toBe('protected');
    // Mia owns B alone: nothing is reassigned behind anyone's back.
    expect(await orgs.removeMember(ADM, 'org_m', MEM)).toBe('last_owner');
    expect((await orgs.members(ADM, 'org_m')).some((r) => r.userId === MEM)).toBe(true);
    await db.pool.query(
      `UPDATE workspace_memberships SET role = 'owner' WHERE workspace_id = 'ws_m_b' AND user_id = '${ADM}'`,
    );
    expect(await orgs.removeMember(ADM, 'org_m', MEM)).toBe('done');
    const left = await db.pool.query(
      `SELECT (SELECT count(*)::int FROM org_memberships WHERE user_id = '${MEM}') AS org,
              (SELECT count(*)::int FROM workspace_memberships WHERE user_id = '${MEM}') AS ws,
              (SELECT revoked_at IS NOT NULL FROM api_keys WHERE id = 'key_m_1') AS revoked,
              (SELECT last_workspace_id FROM users WHERE id = '${MEM}') AS last,
              (SELECT count(*)::int FROM workspace_memberships
                WHERE workspace_id = 'ws_m_b' AND user_id = '${OWN}') AS owen`,
    );
    expect(left.rows[0]).toEqual({ org: 0, ws: 0, revoked: true, last: null, owen: 0 });
    expect(await orgs.removeMember(ADM, 'org_m', MEM)).toBe('not_member');
  });

  it('REQ-733: a member leaves on their own, the owner only after handing the org on', async () => {
    expect(await orgs.removeMember(OWN, 'org_m', OWN)).toBe('protected');
    expect(await orgs.transferOrg(ADM, 'org_m', ADM)).toBe('protected');
    expect(await orgs.transferOrg(ADM, 'org_m', OWN)).toBe('denied');
    expect(await orgs.transferOrg(OWN, 'org_m', OUT)).toBe('not_member');
    expect(await orgs.transferOrg(OWN, 'org_m', ADM)).toBe('done');
    const roles = await db.pool.query<{ user_id: string; role: string }>(
      `SELECT user_id, role FROM org_memberships WHERE org_id = 'org_m' ORDER BY user_id`,
    );
    expect(roles.rows).toEqual([
      { user_id: ADM, role: 'owner' },
      { user_id: OWN, role: 'admin' },
    ]);
    // Owen owns A alone, so A needs another owner before he can leave.
    expect(await orgs.removeMember(OWN, 'org_m', OWN)).toBe('last_owner');
    await db.pool.query(
      `INSERT INTO workspace_memberships (workspace_id, user_id, role) VALUES ('ws_m_a', '${ADM}', 'owner')`,
    );
    expect(await orgs.removeMember(OWN, 'org_m', OWN)).toBe('done');
    expect((await orgs.members(ADM, 'org_m')).map((r) => r.userId)).toEqual([ADM]);
  });

  it('REQ-733: someone with only a workspace role counts as a member, and dropping a workspace revokes their keys there', async () => {
    const WSO = 'usr_m_wso';
    await db.pool.query(`
      INSERT INTO users (id, email) VALUES ('${WSO}', 'wso@example.com');
      INSERT INTO workspaces (id, org_id, name, slug) VALUES ('ws_m_c', 'org_m', 'C', 'ccc');
      INSERT INTO workspace_memberships (workspace_id, user_id, role) VALUES
        ('ws_m_c', '${ADM}', 'owner'), ('ws_m_c', '${WSO}', 'editor'), ('ws_m_b', '${WSO}', 'viewer');
      INSERT INTO api_keys (id, workspace_id, name, prefix, secret_sha256, scopes, created_by_user_id)
      VALUES ('key_m_c', 'ws_m_c', 'k', 'rly_test_wsokey01', decode(repeat('03', 32), 'hex'),
              '{workflows:read}', '${WSO}');
      UPDATE users SET last_workspace_id = 'ws_m_c' WHERE id = '${WSO}';
    `);
    expect((await orgs.members(ADM, 'org_m')).find((r) => r.userId === WSO)).toMatchObject({
      orgRole: 'member',
      workspaces: [
        { workspaceId: 'ws_m_b', role: 'viewer' },
        { workspaceId: 'ws_m_c', role: 'editor' },
      ],
    });
    expect(
      await orgs.updateMember(ADM, 'org_m', WSO, {
        workspaces: [{ workspaceId: 'ws_m_b', role: 'viewer' }],
      }),
    ).toBe('done');
    const after = await db.pool.query(
      `SELECT (SELECT revoked_at IS NOT NULL FROM api_keys WHERE id = 'key_m_c') AS revoked,
              (SELECT last_workspace_id FROM users WHERE id = '${WSO}') AS last,
              (SELECT count(*)::int FROM org_memberships WHERE user_id = '${WSO}') AS org`,
    );
    expect(after.rows[0]).toEqual({ revoked: true, last: null, org: 0 });
    expect(await orgs.updateMember(ADM, 'org_m', WSO, { orgRole: 'admin' })).toBe('done');
    expect((await orgs.members(ADM, 'org_m')).find((r) => r.userId === WSO)?.orgRole).toBe('admin');
    expect(await orgs.removeMember(ADM, 'org_m', WSO)).toBe('done');
    expect((await orgs.members(ADM, 'org_m')).map((r) => r.userId)).toEqual([ADM]);
  });

  it("REQ-733: a sole workspace owner can't be removed from an org with no owner to take it", async () => {
    await db.pool.query(`
      INSERT INTO organizations (id, name, slug) VALUES ('org_m3', 'Ownerless', 'ownerless-m');
      INSERT INTO workspaces (id, org_id, name, slug) VALUES ('ws_m_o', 'org_m3', 'O', 'ooo');
      INSERT INTO org_memberships (user_id, org_id, role) VALUES
        ('${ADM}', 'org_m3', 'admin'), ('${MEM}', 'org_m3', 'member');
      INSERT INTO workspace_memberships (workspace_id, user_id, role) VALUES
        ('ws_m_o', '${MEM}', 'owner');
    `);
    expect(await orgs.removeMember(ADM, 'org_m3', MEM)).toBe('last_owner');
    // A workspace-only member may still leave on their own.
    await db.pool.query(`
      INSERT INTO users (id, email) VALUES ('usr_m_solo', 'solo@example.com');
      INSERT INTO workspace_memberships (workspace_id, user_id, role)
        VALUES ('ws_m_o', 'usr_m_solo', 'viewer');
    `);
    expect(await orgs.removeMember('usr_m_solo', 'org_m3', 'usr_m_solo')).toBe('done');
    const gone = await db.pool.query(
      `SELECT count(*)::int AS n FROM workspace_memberships WHERE user_id = 'usr_m_solo'`,
    );
    expect(gone.rows[0]).toEqual({ n: 0 });
    const kept = await db.pool.query(
      `SELECT count(*)::int AS n FROM org_memberships WHERE org_id = 'org_m3' AND user_id = '${MEM}'`,
    );
    expect(kept.rows[0]).toEqual({ n: 1 });
  });
});

describe('slug redirects (REQ-707)', () => {
  const CY = 'usr_org_cy';
  beforeAll(async () => {
    await db.pool.query(`
      INSERT INTO users (id, email) VALUES ('${CY}', 'cy@example.com');
      INSERT INTO organizations (id, name, slug) VALUES ('org_moves', 'Moves', 'moves-old');
      INSERT INTO workspaces (id, org_id, name, slug) VALUES
        ('ws_moves_a', 'org_moves', 'A', 'alpha'), ('ws_moves_b', 'org_moves', 'B', 'beta');
      INSERT INTO org_memberships (user_id, org_id, role) VALUES ('${CY}', 'org_moves', 'owner');
      INSERT INTO workspace_memberships (workspace_id, user_id, role) VALUES
        ('ws_moves_a', '${CY}', 'owner'), ('ws_moves_b', '${CY}', 'owner');
    `);
  });

  it('REQ-707: a re-slugged org answers to its old slug for 30 days, only for its members, and nobody else can take it', async () => {
    expect(await orgs.updateOrg(CY, 'org_moves', { slug: 'moves-new' })).toBe('done');
    expect(await orgs.orgBySlug(CY, 'moves-old')).toMatchObject({
      orgId: 'org_moves',
      slug: 'moves-new',
    });
    expect(await orgs.orgBySlug(BEN, 'moves-old')).toBeNull();
    expect(await orgs.slugTaken(BEN, 'org', 'moves-old')).toBe(true);
    expect(
      await orgs.createOrg(BEN, {
        id: 'org_squat',
        name: 'S',
        slug: 'moves-old',
        workspaceId: 'ws_squat',
      }),
    ).toBe('slug_taken');
    expect(await orgs.updateOrg(BEN, 'org_ben', { slug: 'moves-old' })).toBe('slug_taken');
    const kept = await db.pool.query<{ days: number }>(
      `SELECT round(extract(epoch FROM expires_at - now()) / 86400)::int AS days
         FROM slug_redirects WHERE org_id = 'org_moves' AND old_slug = 'moves-old'`,
    );
    expect(kept.rows).toEqual([{ days: 30 }]);
  });

  it('REQ-707: an org takes its own old slug back, and an expired redirect frees the slug', async () => {
    expect(await orgs.updateOrg(CY, 'org_moves', { slug: 'moves-old' })).toBe('done');
    expect((await orgs.orgBySlug(CY, 'moves-new'))?.slug).toBe('moves-old');
    const left = await db.pool.query(
      `SELECT old_slug FROM slug_redirects WHERE org_id = 'org_moves' AND kind = 'org'`,
    );
    expect(left.rows).toEqual([{ old_slug: 'moves-new' }]);
    await db.pool.query(`UPDATE slug_redirects SET expires_at = now() WHERE org_id = 'org_moves'`);
    expect(await orgs.orgBySlug(CY, 'moves-new')).toBeNull();
    expect(await orgs.slugTaken(BEN, 'org', 'moves-new')).toBe(false);
    expect(
      await orgs.createOrg(BEN, {
        id: 'org_later',
        name: 'L',
        slug: 'moves-new',
        workspaceId: 'ws_later',
      }),
    ).toBe('done');
  });

  it("REQ-707: a re-slugged workspace is still found by its old slug, which the org's other workspaces can't take", async () => {
    expect(await orgs.updateWorkspace(CY, 'org_moves', 'alpha', { slug: 'alpha-two' })).toBe(
      'done',
    );
    expect(await orgs.updateWorkspace(CY, 'org_moves', 'alpha', { name: 'A renamed' })).toBe(
      'done',
    );
    expect(
      (await orgs.workspaces(CY, 'org_moves')).find((w) => w.id === 'ws_moves_a'),
    ).toMatchObject({ slug: 'alpha-two', name: 'A renamed' });
    expect(await orgs.slugTaken(CY, 'workspace', 'alpha', 'org_moves')).toBe(true);
    expect(await orgs.updateWorkspace(CY, 'org_moves', 'beta', { slug: 'alpha' })).toBe(
      'slug_taken',
    );
    expect(
      await orgs.createWorkspace(CY, 'org_moves', { id: 'ws_moves_c', name: 'C', slug: 'alpha' }),
    ).toBe('slug_taken');
    // The same slug in another org is unaffected.
    expect(await orgs.slugTaken(BEN, 'workspace', 'alpha', 'org_ben')).toBe(false);
    expect(await orgs.updateWorkspace(CY, 'org_moves', 'alpha-two', { slug: 'alpha' })).toBe(
      'done',
    );
    expect(await orgs.updateWorkspace(CY, 'org_moves', 'alpha', { name: 'A' })).toBe('done');
  });

  it('REQ-707: an expired workspace redirect resolves nothing, frees the slug, and is cleared by a re-slug that touches it', async () => {
    expect(await orgs.updateWorkspace(CY, 'org_moves', 'beta', { slug: 'beta-two' })).toBe('done');
    await db.pool.query(
      `UPDATE slug_redirects SET expires_at = now() WHERE org_id = 'org_moves' AND old_slug = 'beta'`,
    );
    expect(await orgs.updateWorkspace(CY, 'org_moves', 'beta', { name: 'X' })).toBe('denied');
    expect(await orgs.slugTaken(CY, 'workspace', 'beta', 'org_moves')).toBe(false);
    expect(await orgs.updateWorkspace(CY, 'org_moves', 'alpha', { slug: 'beta' })).toBe('done');
    const rows = await db.pool.query<{ old_slug: string; target_workspace: string }>(
      `SELECT old_slug, target_workspace FROM slug_redirects
        WHERE org_id = 'org_moves' AND kind = 'workspace' ORDER BY old_slug`,
    );
    // The expired 'beta' row is gone; the live ones from earlier renames stay.
    expect(rows.rows).toEqual([
      { old_slug: 'alpha', target_workspace: 'ws_moves_a' },
      { old_slug: 'alpha-two', target_workspace: 'ws_moves_a' },
    ]);
  });
});

describe('member change lock order (REQ-733)', () => {
  const OWN = 'usr_org_lock_own';
  const MEM = 'usr_org_lock_mem';
  beforeAll(async () => {
    await db.pool.query(`
      INSERT INTO users (id, email) VALUES ('${OWN}', 'lockown@example.com'), ('${MEM}', 'lockmem@example.com');
      INSERT INTO organizations (id, name, slug) VALUES ('org_lock', 'Lock', 'lock-org');
      INSERT INTO workspaces (id, org_id, name, slug) VALUES ('ws_lock', 'org_lock', 'L', 'lock-ws');
      INSERT INTO org_memberships (user_id, org_id, role) VALUES
        ('${OWN}', 'org_lock', 'owner'), ('${MEM}', 'org_lock', 'member');
      INSERT INTO workspace_memberships (workspace_id, user_id, role) VALUES
        ('ws_lock', '${OWN}', 'owner'), ('ws_lock', '${MEM}', 'editor');
    `);
  });

  // Holds `lock` on one connection and runs `call` on another with a short lock timeout.
  async function waitsBehind(lock: string, call: string): Promise<string | undefined> {
    const holder = await db.pool.connect();
    const caller = await db.pool.connect();
    try {
      await holder.query('BEGIN');
      await holder.query(lock);
      await caller.query('BEGIN');
      await caller.query(`SET LOCAL lock_timeout = '200ms'`);
      try {
        await caller.query(call);
        return undefined;
      } catch (err) {
        return typeof err === 'object' && err !== null && 'code' in err
          ? String(err.code)
          : 'error';
      }
    } finally {
      await caller.query('ROLLBACK');
      await holder.query('ROLLBACK');
      caller.release();
      holder.release();
    }
  }

  it("REQ-733: a transfer, removal or role change waits on the target's users row, where account deletion starts", async () => {
    const lock = `SELECT 1 FROM users WHERE id = '${MEM}' FOR UPDATE`;
    for (const call of [
      `SELECT relay_transfer_org('${OWN}', 'org_lock', '${MEM}')`,
      `SELECT relay_remove_org_member('${OWN}', 'org_lock', '${MEM}')`,
      `SELECT relay_update_org_member('${OWN}', 'org_lock', '${MEM}', 'admin', NULL)`,
    ]) {
      expect(await waitsBehind(lock, call), call).toBe('55P03');
    }
  });

  it('REQ-733: member changes wait on the org row that account deletion locks for orgs it owns', async () => {
    const lock = `SELECT 1 FROM organizations WHERE id = 'org_lock' FOR NO KEY UPDATE`;
    for (const call of [
      `SELECT relay_transfer_org('${OWN}', 'org_lock', '${MEM}')`,
      `SELECT relay_remove_org_member('${OWN}', 'org_lock', '${MEM}')`,
    ]) {
      expect(await waitsBehind(lock, call), call).toBe('55P03');
    }
  });

  it('REQ-733: removal and role changes take the workspace member lock before any row', async () => {
    const lock = `SELECT pg_advisory_xact_lock(hashtextextended('relay.members:ws_lock', 0))`;
    for (const call of [
      `SELECT relay_remove_org_member('${OWN}', 'org_lock', '${MEM}')`,
      `SELECT relay_update_org_member('${OWN}', 'org_lock', '${MEM}', 'admin', NULL)`,
    ]) {
      expect(await waitsBehind(lock, call), call).toBe('55P03');
    }
  });

  it("REQ-733: org and workspace writes wait on the caller's users row, so they queue behind deleting that account", async () => {
    const lock = `SELECT 1 FROM users WHERE id = '${OWN}' FOR UPDATE`;
    for (const call of [
      `SELECT relay_update_org('${OWN}', 'org_lock', 'Renamed', NULL, NULL)`,
      `SELECT relay_update_workspace('${OWN}', 'org_lock', 'lock-ws', 'Renamed', NULL, NULL)`,
      `SELECT relay_create_workspace('${OWN}', 'org_lock', 'ws_lock_two', 'Two', 'lock-two')`,
    ]) {
      expect(await waitsBehind(lock, call), call).toBe('55P03');
    }
  });
});
