import { afterAll, beforeAll, expect, it } from 'vitest';
import { createTestDatabase, type TestDatabase } from '../../../../../test/harness/test-db.js';

let db: TestDatabase;

beforeAll(async () => {
  db = await createTestDatabase();
  await db.pool.query(`
    INSERT INTO users (id, email, display_name) VALUES
      ('usr_team_owner', 'team-owner@example.com', 'Owner'),
      ('usr_team_admin', 'team-admin@example.com', 'Admin'),
      ('usr_admin_inviter', 'admin-inviter@example.com', 'Admin inviter');
    INSERT INTO organizations (id, name, slug, personal) VALUES
      ('org_make_team', 'Personal', 'make-team', true),
      ('org_invite_team', 'Invite Personal', 'invite-team', true),
      ('org_admin_invite', 'Admin Invite', 'admin-invite', true);
    INSERT INTO workspaces (id, org_id, name, slug) VALUES
      ('ws_make_team', 'org_make_team', 'Default', 'default'),
      ('ws_invite_team', 'org_invite_team', 'Default', 'default');
    -- The oldest workspace is archived, so the audit row goes to the oldest live one.
    INSERT INTO workspaces (id, org_id, name, slug, created_at, archived_at) VALUES
      ('ws_admin_old', 'org_admin_invite', 'Old', 'old', now() - interval '3 days', now()),
      ('ws_admin_live', 'org_admin_invite', 'Live', 'live', now() - interval '2 days', NULL),
      ('ws_admin_new', 'org_admin_invite', 'New', 'new', now() - interval '1 day', NULL);
    INSERT INTO org_memberships (user_id, org_id, role) VALUES
      ('usr_team_owner', 'org_make_team', 'owner'),
      ('usr_team_admin', 'org_make_team', 'admin'),
      ('usr_team_owner', 'org_invite_team', 'owner'),
      ('usr_team_owner', 'org_admin_invite', 'owner'),
      ('usr_admin_inviter', 'org_admin_invite', 'admin');
  `);
});

afterAll(async () => db.drop());

it('REQ-734: relay_update_org clears personal for the owner and writes the audit summary', async () => {
  const refused = await db.pool.query(
    `SELECT relay_update_org('usr_team_admin', 'org_make_team', NULL, NULL, false) AS ok`,
  );
  expect(refused.rows[0]).toEqual({ ok: false });

  const cleared = await db.pool.query(
    `SELECT relay_update_org('usr_team_owner', 'org_make_team', 'Team', 'made-team', false) AS ok`,
  );
  expect(cleared.rows[0]).toEqual({ ok: true });
  const org = await db.pool.query(
    `SELECT name, slug, personal FROM organizations WHERE id = 'org_make_team'`,
  );
  expect(org.rows[0]).toEqual({ name: 'Team', slug: 'made-team', personal: false });
  const audit = await db.pool.query(
    `SELECT workspace_id, action, target_id, summary FROM audit_events
      WHERE target_id = 'org_make_team'`,
  );
  expect(audit.rows).toEqual([
    {
      workspace_id: 'ws_make_team',
      action: 'org_made_team',
      target_id: 'org_make_team',
      summary: { name: 'Team', slug: 'made-team', personal: false },
    },
  ]);

  // A plain rename afterwards is not audited, as before REQ-734.
  const renamed = await db.pool.query(
    `SELECT relay_update_org('usr_team_owner', 'org_make_team', 'Team Two', NULL, NULL) AS ok`,
  );
  expect(renamed.rows[0]).toEqual({ ok: true });
  const after = await db.pool.query(
    `SELECT count(*)::int AS n FROM audit_events WHERE target_id = 'org_make_team'`,
  );
  expect(after.rows[0]).toEqual({ n: 1 });
});

it('REQ-734: relay_update_org answers true for an org with no live workspace to audit in', async () => {
  await db.pool.query(`
    INSERT INTO organizations (id, name, slug, personal) VALUES ('org_bare_team', 'Bare', 'bare-team', true);
    INSERT INTO org_memberships (user_id, org_id, role) VALUES ('usr_team_owner', 'org_bare_team', 'owner');
  `);
  const cleared = await db.pool.query(
    `SELECT relay_update_org('usr_team_owner', 'org_bare_team', NULL, NULL, false) AS ok`,
  );
  expect(cleared.rows[0]).toEqual({ ok: true });
  const org = await db.pool.query(`SELECT personal FROM organizations WHERE id = 'org_bare_team'`);
  expect(org.rows[0]).toEqual({ personal: false });
});

it('REQ-734: relay_update_org refuses personal true and keeps one signature', async () => {
  await expect(
    db.pool.query(`SELECT relay_update_org('usr_team_owner', 'org_make_team', NULL, NULL, true)`),
  ).rejects.toMatchObject({ code: '22023' });
  const sigs = await db.pool.query(
    `SELECT pg_get_function_identity_arguments(oid) AS args FROM pg_proc WHERE proname = 'relay_update_org'`,
  );
  expect(sigs.rows).toEqual([
    { args: 'p_user text, p_org_id text, p_name text, p_slug text, p_personal boolean' },
  ]);
});

it('REQ-734: relay_create_org_invite clears personal and audits in the same transaction', async () => {
  const made = await db.pool.query(
    `SELECT relay_create_org_invite(
       'usr_team_owner', 'org_invite_team', 'inv_MakeTeam', 'new@example.com', 'member', '[]'::jsonb,
       now() + interval '7 days'
     ) AS result`,
  );
  expect(made.rows[0]).toEqual({ result: 'done' });
  const org = await db.pool.query(
    `SELECT personal FROM organizations WHERE id = 'org_invite_team'`,
  );
  expect(org.rows[0]).toEqual({ personal: false });
  const audit = await db.pool.query(
    `SELECT a.tx_id::text = i.tx_id AS same_tx, a.action, a.summary
       FROM (SELECT tx_id, action, summary FROM audit_events
              WHERE target_id = 'org_invite_team' AND action = 'org_made_team'
              ORDER BY occurred_at DESC LIMIT 1) a,
            (SELECT xmin::text AS tx_id FROM org_invites WHERE id = 'inv_MakeTeam') i`,
  );
  expect(audit.rows[0]).toEqual({
    same_tx: true,
    action: 'org_made_team',
    summary: { personal: false },
  });
});

it('REQ-734: an admin invite clears personal too, audited in the oldest live workspace', async () => {
  const made = await db.pool.query(
    `SELECT relay_create_org_invite(
       'usr_admin_inviter', 'org_admin_invite', 'inv_AdminTeam', 'joiner@example.com', 'member',
       '[]'::jsonb, now() + interval '7 days'
     ) AS result`,
  );
  expect(made.rows[0]).toEqual({ result: 'done' });
  const org = await db.pool.query(
    `SELECT personal FROM organizations WHERE id = 'org_admin_invite'`,
  );
  expect(org.rows[0]).toEqual({ personal: false });
  const audit = await db.pool.query(
    `SELECT workspace_id, actor_id FROM audit_events
      WHERE target_id = 'org_admin_invite' AND action = 'org_made_team'`,
  );
  expect(audit.rows).toEqual([{ workspace_id: 'ws_admin_live', actor_id: 'usr_admin_inviter' }]);

  // A second invite finds a team org and writes nothing more.
  await db.pool.query(
    `SELECT relay_create_org_invite(
       'usr_admin_inviter', 'org_admin_invite', 'inv_AdminTeam2', 'second@example.com', 'member',
       '[]'::jsonb, now() + interval '7 days'
     )`,
  );
  const again = await db.pool.query(
    `SELECT count(*)::int AS n FROM audit_events
      WHERE target_id = 'org_admin_invite' AND action = 'org_made_team'`,
  );
  expect(again.rows[0]).toEqual({ n: 1 });
});
