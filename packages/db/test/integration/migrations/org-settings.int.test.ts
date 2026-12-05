import { afterAll, beforeAll, expect, it } from 'vitest';
import { createDb, createSettingsRepository } from '@relay/db';
import { createTestDatabase, type TestDatabase } from '../../../../../test/harness/test-db.js';

let db: TestDatabase;
beforeAll(async () => {
  db = await createTestDatabase();
  await db.pool.query(`INSERT INTO organizations (id, name) VALUES ('org_other', 'Other');
    INSERT INTO workspaces (id, org_id, name) VALUES ('ws_other', 'org_other', 'Other');
    INSERT INTO users (id, email, display_name) VALUES ('usr_owner', 'owner@example.com', null),
      ('usr_member', 'member@example.com', null);
    INSERT INTO org_memberships (user_id, org_id, role) VALUES ('usr_owner', 'org_default', 'owner'),
      ('usr_member', 'org_default', 'member'), ('usr_member', 'org_other', 'admin');
    INSERT INTO org_settings (org_id, key, value, version, changed_by)
      VALUES ('org_default', 'api_key', '900', 1, 'usr_owner'),
             ('org_other', 'api_key', '5', 1, 'usr_member')`);
});
afterAll(async () => db.drop());

it('REQ-450: org settings are visible only through a workspace of that org and never deleted by the api', async () => {
  const client = await db.pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('SET LOCAL ROLE relay_api');
    expect((await client.query('SELECT * FROM org_settings')).rowCount).toBe(0);
    await client.query("SELECT set_config('relay.workspace_id', 'ws_default', true)");
    expect((await client.query('SELECT org_id, value FROM org_settings')).rows).toEqual([
      { org_id: 'org_default', value: 900 },
    ]);
    expect(
      (await client.query("UPDATE org_settings SET value = '1' WHERE org_id = 'org_other'"))
        .rowCount,
    ).toBe(0);
    await client.query('SAVEPOINT insert_other');
    await expect(
      client.query(`INSERT INTO org_settings (org_id, key, value, version, changed_by)
        VALUES ('org_other', 'hook_ip', '1', 1, 'usr_owner')`),
    ).rejects.toMatchObject({ code: '42501' });
    await client.query('ROLLBACK TO SAVEPOINT insert_other');
    await expect(client.query('DELETE FROM org_settings')).rejects.toMatchObject({
      code: '42501',
    });
    await client.query('ROLLBACK');
    await client.query('BEGIN');
    await client.query('SET LOCAL ROLE relay_worker');
    await expect(client.query('SELECT 1 FROM org_settings')).rejects.toMatchObject({
      code: '42501',
    });
  } finally {
    await client.query('ROLLBACK');
    client.release();
  }
});

it("REQ-450: the repository finds only the workspace org's admins and writes org rows by version", async () => {
  const repo = createSettingsRepository(createDb(db.pool), { workspaceId: 'ws_default' });
  expect(await repo.orgAdminOf('usr_owner')).toBe('org_default');
  // An admin of another org, and a plain member here, are not admins of this workspace's org.
  expect(await repo.orgAdminOf('usr_member')).toBeUndefined();
  expect((await repo.listOrg()).map((row) => [row.key, row.value])).toEqual([['api_key', 900]]);

  expect(await repo.putOrg('org_default', 'api_key', 0, 1, 'usr_owner')).toBeUndefined();
  const cleared = await repo.putOrg('org_default', 'api_key', 1, null, 'usr_owner');
  expect(cleared).toMatchObject({ before: { value: 900 }, after: { value: null, version: 2 } });
  expect(await repo.putOrg('org_default', 'api_key', 1, 7, 'usr_owner')).toBeUndefined();
  expect(await repo.putOrg('org_default', 'hook_ip', 0, 200, 'usr_owner')).toMatchObject({
    before: undefined,
    after: { key: 'hook_ip', value: 200, version: 1 },
  });
  // A workspace value can be cleared to JSON null the same way.
  await repo.put('api_key', 0, 50, 'usr_owner');
  expect(await repo.put('api_key', 1, null, 'usr_owner')).toMatchObject({
    after: { value: null, version: 2 },
  });
});
