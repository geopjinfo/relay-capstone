import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createOrgPlanRepository, DEFAULT_SCOPE } from '@relay/db';
import { UNLIMITED_PLAN } from '@relay/engine';
import { createTestDatabase, type TestDatabase } from '../../../../../test/harness/test-db.js';

let db: TestDatabase;
beforeAll(async () => {
  db = await createTestDatabase();
  await db.pool
    .query(`INSERT INTO organizations (id, name) VALUES ('org_team', 'Team'), ('org_none', 'None');
    INSERT INTO workspaces (id, org_id, name) VALUES ('ws_team_a', 'org_team', 'A'),
      ('ws_team_b', 'org_team', 'B'), ('ws_none', 'org_none', 'None');
    INSERT INTO org_plans (org_id, plan_key, limits)
      VALUES ('org_team', 'team', '{"runs_per_month": 5000, "retention_days": 30}')`);
});
afterAll(async () => db.drop());

describe('org plans (REQ-750)', () => {
  it('REQ-750: single mode org has the unlimited plan after migrations', async () => {
    const plan = await createOrgPlanRepository(createDb(db.pool), DEFAULT_SCOPE).current();
    expect(plan).toEqual(UNLIMITED_PLAN);
  });

  it("REQ-750: every workspace of an org reads the org's plan, with unset keys unlimited", async () => {
    for (const ws of ['ws_team_a', 'ws_team_b']) {
      const plan = await createOrgPlanRepository(createDb(db.pool), { workspaceId: ws }).current();
      expect(plan?.planKey).toBe('team');
      expect(plan?.limits.runs_per_month).toBe(5000);
      expect(plan?.limits.retention_days).toBe(30);
      expect(plan?.limits.members).toBeNull();
    }
    expect(
      await createOrgPlanRepository(createDb(db.pool), { workspaceId: 'ws_none' }).current(),
    ).toBeNull();
  });

  it('REQ-750: a malformed stored limits object fails loudly instead of reading as unlimited', async () => {
    await db.pool.query(
      `INSERT INTO org_plans (org_id, plan_key, limits) VALUES ('org_none', 'bad', '{"members": -2}')`,
    );
    try {
      await expect(
        createOrgPlanRepository(createDb(db.pool), { workspaceId: 'ws_none' }).current(),
      ).rejects.toThrow();
    } finally {
      await db.pool.query(`DELETE FROM org_plans WHERE org_id = 'org_none'`);
    }
  });

  it('REQ-750: the api role reads only its own org plan and cannot change any plan', async () => {
    const client = await db.pool.connect();
    try {
      await client.query('BEGIN');
      await client.query('SET LOCAL ROLE relay_api');
      expect((await client.query('SELECT * FROM org_plans')).rowCount).toBe(0);
      await client.query("SELECT set_config('relay.workspace_id', 'ws_team_a', true)");
      expect((await client.query('SELECT org_id FROM org_plans')).rows).toEqual([
        { org_id: 'org_team' },
      ]);
      await expect(
        client.query(`UPDATE org_plans SET limits = '{}' WHERE org_id = 'org_team'`),
      ).rejects.toMatchObject({ code: '42501' });
      await client.query('ROLLBACK');
      await client.query('BEGIN');
      await client.query('SET LOCAL ROLE relay_worker');
      await expect(client.query('SELECT 1 FROM org_plans')).rejects.toMatchObject({
        code: '42501',
      });
    } finally {
      await client.query('ROLLBACK');
      client.release();
    }
  });

  it('REQ-750: plan keys and limits shapes are checked by the table too', async () => {
    await expect(
      db.pool.query(`INSERT INTO org_plans (org_id, plan_key) VALUES ('org_none', 'Bad Key')`),
    ).rejects.toMatchObject({ code: '23514' });
    await expect(
      db.pool.query(
        `INSERT INTO org_plans (org_id, plan_key, limits) VALUES ('org_none', 'x', '[]')`,
      ),
    ).rejects.toMatchObject({ code: '23514' });
  });
});
