import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  createDb,
  createOperatorAiKeyGrants,
  createOrgPlanRepository,
  createPool,
  createUnitOfWork,
  DEFAULT_SCOPE,
} from '@relay/db';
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

const API_LOGIN = `relay_api_plans_${randomBytes(4).toString('hex')}`;
const PASSWORD = randomBytes(12).toString('hex');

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

  it('REQ-750: the repository run as the api login reads its own org plan through the unit of work', async () => {
    await db.pool.query(`CREATE ROLE ${API_LOGIN} LOGIN PASSWORD '${PASSWORD}' IN ROLE relay_api`);
    const url = new URL(db.url);
    url.username = API_LOGIN;
    url.password = PASSWORD;
    const pool = createPool(
      {
        connectionString: url.toString(),
        max: 1,
        applicationName: 'relay-api:test',
        statementTimeoutMs: 5_000,
        idleInTransactionTimeoutMs: 15_000,
      },
      { onIdleClientError: () => undefined },
    );
    try {
      const read = (workspaceId: string) =>
        createUnitOfWork(createDb(pool), (ex) => createOrgPlanRepository(ex, { workspaceId }), {
          workspaceId,
        }).transaction(async (repo) => ({ ok: true, plan: await repo.current() }));
      expect((await read('ws_team_b')).plan?.planKey).toBe('team');
      expect((await read('ws_default')).plan).toEqual(UNLIMITED_PLAN);
      // A scope naming another org's workspace while the transaction is set to this one sees nothing.
      const crossed = await createUnitOfWork(
        createDb(pool),
        (ex) => createOrgPlanRepository(ex, { workspaceId: 'ws_team_a' }),
        { workspaceId: 'ws_default' },
      ).transaction(async (repo) => ({ ok: true, plan: await repo.current() }));
      expect(crossed.plan).toBeNull();
    } finally {
      await pool.end();
      await db.pool.query(`DROP ROLE IF EXISTS ${API_LOGIN}`);
    }
  });

  it("REQ-756: the api login reads its workspace's org and raw plan limits, null limits with no plan row", async () => {
    const login = `relay_api_orglim_${randomBytes(4).toString('hex')}`;
    await db.pool.query(`CREATE ROLE ${login} LOGIN PASSWORD '${PASSWORD}' IN ROLE relay_api`);
    const url = new URL(db.url);
    url.username = login;
    url.password = PASSWORD;
    const pool = createPool(
      {
        connectionString: url.toString(),
        max: 1,
        applicationName: 'relay-api:test',
        statementTimeoutMs: 5_000,
        idleInTransactionTimeoutMs: 15_000,
      },
      { onIdleClientError: () => undefined },
    );
    try {
      const read = (workspaceId: string) =>
        createUnitOfWork(createDb(pool), (ex) => createOrgPlanRepository(ex, { workspaceId }), {
          workspaceId,
        }).transaction(async (repo) => ({ ok: true, found: await repo.orgLimits() }));
      expect((await read('ws_team_b')).found).toEqual({
        orgId: 'org_team',
        limits: { runs_per_month: 5000, retention_days: 30 },
      });
      expect((await read('ws_none')).found).toEqual({ orgId: 'org_none', limits: null });
      expect((await read('ws_missing')).found).toBeNull();
    } finally {
      await pool.end();
      await db.pool.query(`DROP ROLE IF EXISTS ${login}`);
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

describe("the operator's AI key grant (REQ-754)", () => {
  it('REQ-754: the worker reads only the grant, which is true only for a JSON true in the org plan', async () => {
    await db.pool
      .query(`INSERT INTO organizations (id, name) VALUES ('org_ai', 'AI'), ('org_str', 'S');
      INSERT INTO workspaces (id, org_id, name) VALUES ('ws_ai', 'org_ai', 'AI'), ('ws_str', 'org_str', 'S');
      INSERT INTO org_plans (org_id, plan_key, limits) VALUES
        ('org_ai', 'contact', '{"operator_ai_key": true}'),
        ('org_str', 'contact', '{"operator_ai_key": "true"}')`);
    const client = await db.pool.connect();
    try {
      await client.query('BEGIN');
      await client.query('SET LOCAL ROLE relay_worker');
      const grant = async (ws: string) =>
        (await client.query<{ g: boolean }>('SELECT relay_org_operator_ai_key($1) AS g', [ws]))
          .rows[0]?.g;
      expect(await grant('ws_ai')).toBe(true);
      // A plan without the key, a string, no plan row, and an unknown workspace all refuse.
      expect(await grant('ws_team_a')).toBe(false);
      expect(await grant('ws_str')).toBe(false);
      expect(await grant('ws_none')).toBe(false);
      expect(await grant('ws_missing')).toBe(false);
      expect(await grant('ws_default')).toBe(false);
      // The plans themselves stay out of the worker's reach (REQ-750).
      await expect(client.query('SELECT 1 FROM org_plans')).rejects.toMatchObject({
        code: '42501',
      });
    } finally {
      await client.query('ROLLBACK');
      client.release();
    }
    const grants = createOperatorAiKeyGrants(createDb(db.pool));
    expect(await grants.granted('ws_ai')).toBe(true);
    expect(await grants.granted('ws_team_b')).toBe(false);
  });

  it("REQ-754: the api reads the grant of its own workspace's org plan, true only for a JSON true", async () => {
    await db.pool
      .query(`INSERT INTO organizations (id, name) VALUES ('org_api_yes', 'Y'), ('org_api_bad', 'B');
      INSERT INTO workspaces (id, org_id, name) VALUES ('ws_api_yes', 'org_api_yes', 'Y'),
        ('ws_api_bad', 'org_api_bad', 'B');
      INSERT INTO org_plans (org_id, plan_key, limits) VALUES
        ('org_api_yes', 'contact', '{"operator_ai_key": true}'),
        ('org_api_bad', 'contact', '{"operator_ai_key": 1}')`);
    const grant = (workspaceId: string) =>
      createOrgPlanRepository(createDb(db.pool), { workspaceId }).operatorAiKey();
    expect(await grant('ws_api_yes')).toBe(true);
    // A bad value refuses rather than throws, a plan without the key and no plan refuse too.
    expect(await grant('ws_api_bad')).toBe(false);
    expect(await grant('ws_team_a')).toBe(false);
    expect(await grant('ws_none')).toBe(false);
    expect(await grant('ws_default')).toBe(false);
  });
});
