import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createSupportAccessLookup, createSupportGrantRepository } from '@relay/db';
import { createTestDatabase, type TestDatabase } from '../../../../../test/harness/test-db.js';

let db: TestDatabase;

beforeAll(async () => {
  db = await createTestDatabase();
  await db.pool.query(`
    INSERT INTO organizations (id, name) VALUES ('org_sa_a', 'A'), ('org_sa_b', 'B');
    INSERT INTO workspaces (id, org_id, name) VALUES ('ws_sa_a1', 'org_sa_a', 'A1'),
      ('ws_sa_a2', 'org_sa_a', 'A2'), ('ws_sa_b', 'org_sa_b', 'B')`);
});
afterAll(async () => db.drop());

const grants = (workspaceId: string) =>
  createSupportGrantRepository(createDb(db.pool), { workspaceId });

describe('support access repository (REQ-781)', () => {
  it("REQ-781: a grant from one workspace covers its org; the lookup answers the org's workspaces only while it is active", async () => {
    const lookup = createSupportAccessLookup(createDb(db.pool));
    expect(await lookup.activeFor('org_sa_a')).toBeNull();
    const g = await grants('ws_sa_a1').create('sgr_repo-1', 'usr_owner', 24);
    const hours = (g.expiresAt.getTime() - g.createdAt.getTime()) / 3_600_000;
    expect(hours).toBeCloseTo(24, 3);
    expect((await grants('ws_sa_a2').listActive()).map((x) => x.id)).toEqual(['sgr_repo-1']);
    expect(await grants('ws_sa_b').listActive()).toEqual([]);
    expect(await lookup.activeFor('org_sa_a')).toEqual({
      grantId: 'sgr_repo-1',
      expiresAt: g.expiresAt,
      workspaceIds: ['ws_sa_a1', 'ws_sa_a2'],
    });
    expect(await lookup.activeFor('org_sa_b')).toBeNull();
    // Another org's workspace can't revoke it; its own org's can, once.
    expect(await grants('ws_sa_b').revoke('sgr_repo-1', 'usr_x')).toBeNull();
    expect((await grants('ws_sa_a2').revoke('sgr_repo-1', 'usr_owner'))?.id).toBe('sgr_repo-1');
    expect(await grants('ws_sa_a2').revoke('sgr_repo-1', 'usr_owner')).toBeNull();
    expect(await grants('ws_sa_a1').isActive('sgr_repo-1')).toBe(false);
    expect(await lookup.activeFor('org_sa_a')).toBeNull();
  });

  it('REQ-781: an expired grant is inactive, and the table refuses one longer than 7 days', async () => {
    await db.pool.query(`INSERT INTO support_grants (id, org_id, granted_by, created_at, expires_at)
      VALUES ('sgr_repo-old', 'org_sa_b', 'usr_owner', now() - interval '2 days', now() - interval '1 day')`);
    expect(await grants('ws_sa_b').isActive('sgr_repo-old')).toBe(false);
    expect(await createSupportAccessLookup(createDb(db.pool)).activeFor('org_sa_b')).toBeNull();
    await expect(grants('ws_sa_b').create('sgr_repo-long', 'usr_owner', 169)).rejects.toThrow();
    await expect(
      db.pool.query(`INSERT INTO support_grants (id, org_id, granted_by, expires_at)
        VALUES ('sgr_repo-long', 'org_sa_b', 'usr_owner', now() + interval '8 days')`),
    ).rejects.toMatchObject({ code: '23514' });
  });

  it("REQ-781: the api role sees and changes only its own org's grants and never deletes one; the worker reads none", async () => {
    await grants('ws_sa_b').create('sgr_repo-b', 'usr_owner', 1);
    const client = await db.pool.connect();
    try {
      await client.query('BEGIN');
      await client.query('SET LOCAL ROLE relay_api');
      expect((await client.query('SELECT id FROM support_grants')).rowCount).toBe(0);
      await client.query("SELECT set_config('relay.workspace_id', 'ws_sa_a1', true)");
      expect(
        (await client.query(`SELECT id FROM support_grants WHERE id = 'sgr_repo-b'`)).rowCount,
      ).toBe(0);
      await expect(
        client.query(`INSERT INTO support_grants (id, org_id, granted_by, expires_at)
          VALUES ('sgr_repo-x', 'org_sa_b', 'usr_x', now() + interval '1 hour')`),
      ).rejects.toMatchObject({ code: '42501' });
      await client.query('ROLLBACK');
      await client.query('BEGIN');
      await client.query('SET LOCAL ROLE relay_api');
      await client.query("SELECT set_config('relay.workspace_id', 'ws_sa_b', true)");
      await expect(
        client.query(`DELETE FROM support_grants WHERE id = 'sgr_repo-b'`),
      ).rejects.toMatchObject({ code: '42501' });
      await client.query('ROLLBACK');
      await client.query('BEGIN');
      await client.query('SET LOCAL ROLE relay_worker');
      await expect(client.query('SELECT 1 FROM support_grants')).rejects.toMatchObject({
        code: '42501',
      });
      await client.query('ROLLBACK');
      const fns = await client.query<{ role: string; ok: boolean }>(
        `SELECT r AS role, has_function_privilege(r, 'relay_support_access(text)', 'EXECUTE') AS ok
           FROM unnest(ARRAY['relay_api', 'relay_worker', 'relay_purge']) r ORDER BY r`,
      );
      expect(fns.rows).toEqual([
        { role: 'relay_api', ok: true },
        { role: 'relay_purge', ok: false },
        { role: 'relay_worker', ok: false },
      ]);
    } finally {
      await client.query('ROLLBACK');
      client.release();
    }
  });

  it("REQ-781: the api role can't choose a grant's created_at, so the 7-day bound always runs from now", async () => {
    const client = await db.pool.connect();
    try {
      await client.query('BEGIN');
      await client.query('SET LOCAL ROLE relay_api');
      await client.query("SELECT set_config('relay.workspace_id', 'ws_sa_b', true)");
      await expect(
        client.query(`INSERT INTO support_grants (id, org_id, granted_by, created_at, expires_at)
          VALUES ('sgr_repo-back', 'org_sa_b', 'usr_x', now() + interval '30 days',
                  now() + interval '31 days')`),
      ).rejects.toMatchObject({ code: '42501' });
      await client.query('ROLLBACK');
      await client.query('BEGIN');
      await client.query('SET LOCAL ROLE relay_api');
      await client.query("SELECT set_config('relay.workspace_id', 'ws_sa_b', true)");
      const ok = await client.query<{ fresh: boolean }>(
        `INSERT INTO support_grants (id, org_id, granted_by, expires_at)
           VALUES ('sgr_repo-api', 'org_sa_b', 'usr_x', now() + interval '1 hour')
         RETURNING created_at = now() AS fresh`,
      );
      expect(ok.rows).toEqual([{ fresh: true }]);
    } finally {
      await client.query('ROLLBACK');
      client.release();
    }
    await expect(
      db.pool.query(`INSERT INTO support_grants (id, org_id, granted_by, created_at, expires_at)
        VALUES ('sgr_repo-neg', 'org_sa_b', 'usr_x', now(), now() - interval '1 minute')`),
    ).rejects.toMatchObject({ code: '23514', constraint: 'support_grants_window' });
  });

  it('REQ-781: a revoked grant is final; no role, the owner included, can restore or rewrite it', async () => {
    await grants('ws_sa_b').create('sgr_repo-final', 'usr_owner', 2);
    expect((await grants('ws_sa_b').revoke('sgr_repo-final', 'usr_owner'))?.id).toBe(
      'sgr_repo-final',
    );
    await expect(
      db.pool.query(
        `UPDATE support_grants SET revoked_at = NULL, revoked_by = NULL WHERE id = 'sgr_repo-final'`,
      ),
    ).rejects.toMatchObject({ code: '23514' });
    await expect(
      db.pool.query(`UPDATE support_grants SET revoked_by = 'usr_y' WHERE id = 'sgr_repo-final'`),
    ).rejects.toMatchObject({ code: '23514' });
    const client = await db.pool.connect();
    try {
      await client.query('BEGIN');
      await client.query('SET LOCAL ROLE relay_api');
      await client.query("SELECT set_config('relay.workspace_id', 'ws_sa_b', true)");
      await expect(
        client.query(
          `UPDATE support_grants SET revoked_at = NULL, revoked_by = NULL WHERE id = 'sgr_repo-final'`,
        ),
      ).rejects.toMatchObject({ code: '23514' });
    } finally {
      await client.query('ROLLBACK');
      client.release();
    }
    expect(await grants('ws_sa_b').isActive('sgr_repo-final')).toBe(false);
  });
});
