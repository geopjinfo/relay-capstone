import { createHash, randomBytes, randomUUID } from 'node:crypto';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  createAccountTokenRepository,
  createDb,
  createOrgInviteRepository,
  type OrgInviteRepository,
} from '@relay/db';
import { createTestDatabase, type TestDatabase } from '../../../../../test/harness/test-db.js';

// REQ-732 part two (D-2207): an invite's preview and accept, through a relay_api login.
let db: TestDatabase;
let apiPool: pg.Pool;
let invites: OrgInviteRepository;

const OWNER = 'usr_acc_owner';
const NEWBIE = 'usr_acc_new';
const UNVERIFIED = 'usr_acc_unv';
const INSIDER = 'usr_acc_in';
const week = "now() + interval '7 days'";

async function invite(id: string, email: string, extra = ''): Promise<void> {
  await db.pool.query(
    `INSERT INTO org_invites (id, org_id, email, org_role, workspaces, invited_by, expires_at)
     VALUES ($1, 'org_acc', $2, 'admin',
             '[{"workspace_id": "ws_acc_b", "role": "editor"},
               {"workspace_id": "ws_acc_old", "role": "viewer"},
               {"workspace_id": "ws_acc_a", "role": "viewer"}]', '${OWNER}', ${week})${extra}`,
    [id, email],
  );
}

beforeAll(async () => {
  db = await createTestDatabase();
  await db.pool.query(`
    INSERT INTO users (id, email, display_name, email_verified_at) VALUES
      ('${OWNER}', 'owner@acc.test', 'Olive Owner', now()),
      ('${NEWBIE}', 'New@Person.test', NULL, now()),
      ('${UNVERIFIED}', 'unv@person.test', NULL, NULL),
      ('${INSIDER}', 'in@person.test', NULL, now());
    INSERT INTO organizations (id, name, slug, personal) VALUES ('org_acc', 'Acme', 'acme-acc', false);
    INSERT INTO workspaces (id, org_id, name, slug, created_at) VALUES
      ('ws_acc_a', 'org_acc', 'Alpha', 'alpha', now() - interval '2 days'),
      ('ws_acc_b', 'org_acc', 'Beta', 'beta', now() - interval '1 day'),
      ('ws_acc_old', 'org_acc', 'Old', 'old', now() - interval '3 days');
    UPDATE workspaces SET archived_at = now() WHERE id = 'ws_acc_old';
    INSERT INTO org_memberships (user_id, org_id, role) VALUES ('${OWNER}', 'org_acc', 'owner');
    INSERT INTO workspace_memberships (workspace_id, user_id, role) VALUES
      ('ws_acc_a', '${OWNER}', 'owner'), ('ws_acc_b', '${OWNER}', 'owner'),
      ('ws_acc_b', '${INSIDER}', 'viewer');
  `);
  const login = `relay_acc_${randomBytes(5).toString('hex')}`;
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

describe('org invite preview and accept (REQ-732, D-2207)', () => {
  it('REQ-732: the preview names the org, the inviter by display name and the active workspaces', async () => {
    await invite('inv_preview', 'p@person.test');
    const preview = await invites.preview('inv_preview');
    expect(preview?.expiresAt).toBeInstanceOf(Date);
    expect({ ...preview, expiresAt: null }).toEqual({
      orgId: 'org_acc',
      orgName: 'Acme',
      invitedBy: 'Olive Owner',
      email: 'p@person.test',
      orgRole: 'admin',
      workspaces: [
        { name: 'Alpha', role: 'viewer' },
        { name: 'Beta', role: 'editor' },
      ],
      expiresAt: null,
      anchorWorkspaceId: 'ws_acc_a',
    });
  });

  it('REQ-732: no preview for an unknown, revoked, accepted or expired invite', async () => {
    await invite('inv_revoked', 'r@person.test');
    await db.pool.query(`UPDATE org_invites SET revoked_at = now() WHERE id = 'inv_revoked'`);
    await db.pool.query(
      `INSERT INTO org_invites (id, org_id, email, org_role, created_at, expires_at)
       VALUES ('inv_expired', 'org_acc', 'e@person.test', 'member',
               now() - interval '8 days', now() - interval '1 day')`,
    );
    for (const id of ['inv_unknown', 'inv_revoked', 'inv_expired']) {
      expect(await invites.preview(id)).toBeNull();
    }
  });

  it('REQ-732: accept joins the org and its active named workspaces, once', async () => {
    await invite('inv_join', 'new@person.test');
    expect(await invites.accept(NEWBIE, 'inv_join', false)).toBe('ok');
    const untouched = await db.pool.query(
      `SELECT 1 FROM org_memberships WHERE user_id = '${NEWBIE}' AND org_id = 'org_acc'`,
    );
    expect(untouched.rows).toEqual([]);
    expect(await invites.accept(NEWBIE, 'inv_join', true)).toBe('done');
    const org = await db.pool.query(
      `SELECT role FROM org_memberships WHERE user_id = '${NEWBIE}' AND org_id = 'org_acc'`,
    );
    expect(org.rows).toEqual([{ role: 'admin' }]);
    const ws = await db.pool.query(
      `SELECT workspace_id, role FROM workspace_memberships
        WHERE user_id = '${NEWBIE}' ORDER BY workspace_id`,
    );
    expect(ws.rows).toEqual([
      { workspace_id: 'ws_acc_a', role: 'viewer' },
      { workspace_id: 'ws_acc_b', role: 'editor' },
    ]);
    const user = await db.pool.query(`SELECT last_workspace_id FROM users WHERE id = '${NEWBIE}'`);
    expect(user.rows).toEqual([{ last_workspace_id: 'ws_acc_a' }]);
    const row = await db.pool.query(
      `SELECT accepted_by FROM org_invites WHERE id = 'inv_join' AND accepted_at IS NOT NULL`,
    );
    expect(row.rows).toEqual([{ accepted_by: NEWBIE }]);
    expect(await invites.accept(NEWBIE, 'inv_join', true)).toBe('gone');
    expect(await invites.preview('inv_join')).toBeNull();
  });

  it('REQ-732: another address, an unverified email or someone already in the org is refused', async () => {
    await invite('inv_other', 'someone@person.test');
    expect(await invites.accept(INSIDER, 'inv_other', true)).toBe('email_mismatch');
    await invite('inv_unv', 'unv@person.test');
    expect(await invites.accept(UNVERIFIED, 'inv_unv', true)).toBe('unverified');
    await invite('inv_in', 'in@person.test');
    expect(await invites.accept(INSIDER, 'inv_in', true)).toBe('member');
    expect(await invites.accept(INSIDER, 'inv_unknown', true)).toBe('gone');
    const open = await db.pool.query(
      `SELECT count(*)::int AS n FROM org_invites
        WHERE id IN ('inv_other', 'inv_unv', 'inv_in') AND accepted_at IS NULL`,
    );
    expect(open.rows).toEqual([{ n: 3 }]);
  });

  it('REQ-732: an org with every workspace archived has no preview, so its link is dead', async () => {
    await db.pool.query(`
      INSERT INTO organizations (id, name, slug, personal) VALUES ('org_arch', 'Gone', 'gone-acc', false);
      INSERT INTO workspaces (id, org_id, name, slug, archived_at)
        VALUES ('ws_arch_only', 'org_arch', 'Only', 'only', now());
      INSERT INTO org_invites (id, org_id, email, org_role, invited_by, expires_at)
        VALUES ('inv_arch', 'org_arch', 'a@person.test', 'member', '${OWNER}', ${week});
    `);
    expect(await invites.preview('inv_arch')).toBeNull();
  });

  it('REQ-732: two accepts into one org wait for each other between the check and the join', async () => {
    await db.pool.query(`
      INSERT INTO users (id, email, email_verified_at) VALUES
        ('usr_acc_race1', 'race1@person.test', now()), ('usr_acc_race2', 'race2@person.test', now());
    `);
    await invite('inv_race1', 'race1@person.test');
    await invite('inv_race2', 'race2@person.test');
    const first = await apiPool.connect();
    const second = await apiPool.connect();
    try {
      await first.query('BEGIN');
      const checked = await first.query<{ a: string }>(
        `SELECT relay_accept_org_invite('usr_acc_race1', 'inv_race1', false) AS a`,
      );
      expect(checked.rows).toEqual([{ a: 'ok' }]);
      // The first accept still holds the org's member locks, so the second can't check yet.
      await second.query('BEGIN');
      await second.query(`SET LOCAL lock_timeout = '300ms'`);
      await expect(
        second.query(`SELECT relay_accept_org_invite('usr_acc_race2', 'inv_race2', false)`),
      ).rejects.toMatchObject({ code: '55P03' });
      await second.query('ROLLBACK');
      await first.query(`SELECT relay_accept_org_invite('usr_acc_race1', 'inv_race1', true)`);
      await first.query('COMMIT');
      const after = await second.query<{ a: string }>(
        `SELECT relay_accept_org_invite('usr_acc_race2', 'inv_race2', false) AS a`,
      );
      expect(after.rows).toEqual([{ a: 'ok' }]);
    } finally {
      first.release();
      second.release();
    }
  });

  it('REQ-732: peek reads a live token without spending it, and nothing once spent', async () => {
    const tokens = createAccountTokenRepository(createDb(apiPool));
    const digest = createHash('sha256').update(randomBytes(32)).digest();
    await tokens.issue({
      id: `atk_${randomUUID()}`,
      purpose: 'invite',
      tokenSha256: digest,
      subject: 'inv_peek',
      email: 'peek@person.test',
      ttlSeconds: 600,
    });
    expect(await tokens.peek(digest, 'invite')).toEqual({
      subject: 'inv_peek',
      email: 'peek@person.test',
    });
    expect(await tokens.peek(digest, 'reset_password')).toBeNull();
    expect((await tokens.spend(digest, 'invite')).ok).toBe(true);
    expect(await tokens.peek(digest, 'invite')).toBeNull();
  });
});
