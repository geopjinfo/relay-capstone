import { randomBytes } from 'node:crypto';
import pg from 'pg';
import { sql } from 'kysely';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createOrgInviteRepository, type OrgInviteRepository } from '@relay/db';
import { createTestDatabase, type TestDatabase } from '../../../../../test/harness/test-db.js';

// Through a relay_api login, as the api calls these owner's functions (REQ-732, D-2205).
let db: TestDatabase;
let apiPool: pg.Pool;
let invites: OrgInviteRepository;

const OWNER = 'usr_inv_owner';
const ADMIN = 'usr_inv_admin';
const PLAIN = 'usr_inv_plain';
const WS_ONLY = 'usr_inv_wsonly';
const OUTSIDER = 'usr_inv_out';
const week = () => new Date(Date.now() + 7 * 86_400_000);
let n = 0;
const nextId = () => `inv_t${String((n += 1))}`;

beforeAll(async () => {
  db = await createTestDatabase();
  await db.pool.query(`
    INSERT INTO users (id, email, display_name) VALUES
      ('${OWNER}', 'owner@acme.test', 'Olive Owner'), ('${ADMIN}', 'admin@acme.test', '  '),
      ('${PLAIN}', 'plain@acme.test', 'Pat'), ('${WS_ONLY}', 'ws@acme.test', NULL),
      ('${OUTSIDER}', 'Out@Elsewhere.test', NULL);
    INSERT INTO organizations (id, name, slug, personal) VALUES
      ('org_inv', 'Acme', 'acme-inv', false), ('org_other', 'Other', 'other-inv', false);
    INSERT INTO workspaces (id, org_id, name, slug) VALUES
      ('ws_inv_a', 'org_inv', 'A', 'alpha'), ('ws_inv_b', 'org_inv', 'B', 'beta'),
      ('ws_inv_old', 'org_inv', 'Old', 'old'), ('ws_other', 'org_other', 'O', 'other');
    UPDATE workspaces SET archived_at = now() WHERE id = 'ws_inv_old';
    INSERT INTO org_memberships (user_id, org_id, role) VALUES
      ('${OWNER}', 'org_inv', 'owner'), ('${ADMIN}', 'org_inv', 'admin'),
      ('${PLAIN}', 'org_inv', 'member'), ('${OUTSIDER}', 'org_other', 'owner');
    INSERT INTO workspace_memberships (workspace_id, user_id, role) VALUES
      ('ws_inv_a', '${OWNER}', 'owner'), ('ws_inv_b', '${WS_ONLY}', 'viewer');
  `);
  const login = `relay_inv_${randomBytes(5).toString('hex')}`;
  const password = randomBytes(16).toString('hex');
  await db.pool.query(`CREATE ROLE ${login} LOGIN PASSWORD '${password}' IN ROLE relay_api`);
  const url = new URL(db.url);
  url.username = login;
  url.password = password;
  apiPool = new pg.Pool({ connectionString: url.toString(), max: 2 });
  apiPool.on('error', () => undefined);
  invites = createOrgInviteRepository(createDb(apiPool));
});
afterAll(async () => {
  await apiPool.end();
  await db.drop();
});

describe('org invite repository (REQ-732, D-2205)', () => {
  it('REQ-732: an owner or admin invites with an org role and workspace roles; the list names the inviter, never by email', async () => {
    const id = nextId();
    expect(
      await invites.create(OWNER, 'org_inv', {
        id,
        email: 'New@Person.test',
        orgRole: 'admin',
        workspaces: [
          { workspaceId: 'ws_inv_b', role: 'editor' },
          { workspaceId: 'ws_inv_a', role: 'viewer' },
        ],
        expiresAt: week(),
      }),
    ).toBe('done');
    const byAdmin = nextId();
    expect(
      await invites.create(ADMIN, 'org_inv', {
        id: byAdmin,
        email: 'second@person.test',
        orgRole: 'member',
        workspaces: [],
        expiresAt: week(),
      }),
    ).toBe('done');
    const open = await invites.pending(OWNER, 'org_inv');
    expect(open.map((i) => [i.id, i.email, i.orgRole, i.invitedBy])).toEqual([
      [byAdmin, 'second@person.test', 'member', 'a member'],
      [id, 'new@person.test', 'admin', 'Olive Owner'],
    ]);
    expect(open[1]?.workspaces).toEqual([
      { workspaceId: 'ws_inv_a', role: 'viewer' },
      { workspaceId: 'ws_inv_b', role: 'editor' },
    ]);
  });

  it('REQ-732: a plain member, a workspace-only member and an outsider are denied and see no invites', async () => {
    const invite = {
      id: nextId(),
      email: 'x@person.test',
      orgRole: 'member' as const,
      workspaces: [],
      expiresAt: week(),
    };
    for (const who of [PLAIN, WS_ONLY, OUTSIDER]) {
      expect(await invites.create(who, 'org_inv', invite)).toBe('denied');
      expect(await invites.pending(who, 'org_inv')).toEqual([]);
      expect(await invites.revoke(who, 'org_inv', invite.id)).toBe('denied');
    }
  });

  it('REQ-732: never grants owner at the org level and refuses workspaces outside the org, archived or twice', async () => {
    const base = { email: 'w@person.test', expiresAt: week() };
    await expect(
      db.pool.query(
        `SELECT relay_create_org_invite('${OWNER}', 'org_inv', 'inv_owner', 'w@person.test', 'owner', '[]'::jsonb, now() + interval '7 days')`,
      ),
    ).rejects.toThrow(/can not be granted/);
    for (const workspaces of [
      [{ workspaceId: 'ws_other', role: 'viewer' as const }],
      [{ workspaceId: 'ws_inv_old', role: 'viewer' as const }],
      [
        { workspaceId: 'ws_inv_a', role: 'viewer' as const },
        { workspaceId: 'ws_inv_a', role: 'editor' as const },
      ],
    ]) {
      expect(
        await invites.create(OWNER, 'org_inv', {
          ...base,
          id: nextId(),
          orgRole: 'member',
          workspaces,
        }),
      ).toBe('invalid_workspace');
    }
  });

  it('REQ-732: an address already in the org, by org or workspace role, is refused; an outsider of another org is not', async () => {
    const make = (email: string) =>
      invites.create(OWNER, 'org_inv', {
        id: nextId(),
        email,
        orgRole: 'member',
        workspaces: [],
        expiresAt: week(),
      });
    expect(await make('PLAIN@acme.test')).toBe('member');
    expect(await make('ws@acme.test')).toBe('member');
    expect(await make('out@elsewhere.test')).toBe('done');
  });

  it('REQ-732: inviting an address again replaces its open invite; revoke closes it once', async () => {
    const first = nextId();
    const second = nextId();
    const make = (id: string) =>
      invites.create(ADMIN, 'org_inv', {
        id,
        email: 'again@person.test',
        orgRole: 'member',
        workspaces: [],
        expiresAt: week(),
      });
    expect(await make(first)).toBe('done');
    expect(await make(second)).toBe('done');
    const ids = (await invites.pending(OWNER, 'org_inv'))
      .filter((i) => i.email === 'again@person.test')
      .map((i) => i.id);
    expect(ids).toEqual([second]);
    expect(await invites.revoke(OWNER, 'org_inv', first)).toBe('not_found');
    expect(await invites.revoke(OWNER, 'org_inv', second)).toBe('done');
    expect(await invites.revoke(OWNER, 'org_inv', second)).toBe('not_found');
    const kept = await db.pool.query<{ id: string; revoked: boolean }>(
      `SELECT id, revoked_at IS NOT NULL AS revoked FROM org_invites
        WHERE email = 'again@person.test' ORDER BY id`,
    );
    expect(kept.rows).toEqual([
      { id: first, revoked: true },
      { id: second, revoked: true },
    ]);
  });

  it('REQ-732: expired invites drop off the list; the org holds at most 200 open ones', async () => {
    await db.pool.query(`
      INSERT INTO org_invites (id, org_id, email, org_role, invited_by, created_at, expires_at)
      VALUES ('inv_gone', 'org_other', 'gone@person.test', 'member', '${OUTSIDER}',
              now() - interval '8 days', now() - interval '1 day');
      INSERT INTO org_invites (id, org_id, email, org_role, invited_by, created_at, expires_at)
      SELECT 'inv_bulk' || g, 'org_other', 'bulk' || g || '@person.test', 'member', '${OUTSIDER}',
             now() - interval '2 hours', now() + interval '7 days'
        FROM generate_series(1, 199) g;
    `);
    expect((await invites.pending(OUTSIDER, 'org_other')).map((i) => i.id)).not.toContain(
      'inv_gone',
    );
    // An expired invite is no longer open, so there is nothing to revoke.
    expect(await invites.revoke(OUTSIDER, 'org_other', 'inv_gone')).toBe('not_found');
    const make = (email: string) =>
      invites.create(OUTSIDER, 'org_other', {
        id: nextId(),
        email,
        orgRole: 'member',
        workspaces: [],
        expiresAt: week(),
      });
    expect(await make('one-more@person.test')).toBe('done');
    expect(await make('too-many@person.test')).toBe('too_many');
    // Replacing an open invite doesn't add one, so it still fits.
    expect(await make('bulk1@person.test')).toBe('done');
  });

  it('REQ-732: two admins inviting one address at once both succeed and leave one open invite', async () => {
    const email = 'race@person.test';
    const make = (who: string) =>
      invites.create(who, 'org_inv', {
        id: nextId(),
        email,
        orgRole: 'member',
        workspaces: [],
        expiresAt: week(),
      });
    for (let round = 0; round < 5; round += 1) {
      expect(await Promise.all([make(OWNER), make(ADMIN)])).toEqual(['done', 'done']);
    }
    const open = await db.pool.query<{ n: string }>(
      `SELECT count(*) AS n FROM org_invites
        WHERE email = $1 AND accepted_at IS NULL AND revoked_at IS NULL`,
      [email],
    );
    expect(open.rows[0]?.n).toBe('1');
  });

  it('REQ-732: an org makes at most 100 invites an hour, revoked ones included', async () => {
    await db.pool.query(`
      INSERT INTO org_invites (id, org_id, email, org_role, invited_by, expires_at, revoked_at)
      SELECT 'inv_hour' || g, 'org_inv', 'hour' || g || '@person.test', 'member', '${OWNER}',
             now() + interval '7 days', now()
        FROM generate_series(1, 100) g;
      INSERT INTO org_invites (id, org_id, email, org_role, invited_by, created_at, expires_at)
      VALUES ('inv_houropen', 'org_inv', 'late@person.test', 'member', '${OWNER}',
              now() - interval '1 day', now() + interval '6 days');
    `);
    expect(
      await invites.create(OWNER, 'org_inv', {
        id: nextId(),
        email: 'late@person.test',
        orgRole: 'member',
        workspaces: [],
        expiresAt: week(),
      }),
    ).toBe('too_many');
    // A refused re-invite leaves the address's open invite as it was.
    const kept = await db.pool.query<{ revoked: boolean }>(
      `SELECT revoked_at IS NOT NULL AS revoked FROM org_invites WHERE id = 'inv_houropen'`,
    );
    expect(kept.rows).toEqual([{ revoked: false }]);
  });

  it('REQ-732: lockFor holds an address across orgs until commit, and other addresses go by', async () => {
    const kdb = createDb(apiPool);
    let release: () => void = () => undefined;
    const held = new Promise<void>((r) => {
      release = r;
    });
    let locked: () => void = () => undefined;
    const isLocked = new Promise<void>((r) => {
      locked = r;
    });
    const first = kdb.transaction().execute(async (tx) => {
      await createOrgInviteRepository(tx).lockFor('org_inv', 'shared@person.test');
      locked();
      await held;
    });
    await isLocked;
    const tryLock = (org: string, email: string) =>
      kdb.transaction().execute(async (tx) => {
        await sql`SET LOCAL lock_timeout = '300ms'`.execute(tx);
        await createOrgInviteRepository(tx).lockFor(org, email);
      });
    // Same address from another org waits on the address lock; another address only on the org.
    await expect(tryLock('org_other', 'shared@person.test')).rejects.toThrow(/lock timeout/);
    await expect(tryLock('org_other', 'else@person.test')).resolves.toBeUndefined();
    release();
    await first;
    await expect(tryLock('org_other', 'shared@person.test')).resolves.toBeUndefined();
  });

  it('REQ-732: the api role reads and writes org_invites only through the functions', async () => {
    await expect(apiPool.query('SELECT 1 FROM org_invites LIMIT 1')).rejects.toThrow(
      /permission denied/,
    );
  });
});
