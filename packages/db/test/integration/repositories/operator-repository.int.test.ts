import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  createDb,
  createOperatorRepository,
  createOrgPlanRepository,
  createOrgSuspensionRepository,
  type OperatorActor,
} from '@relay/db';
import { createTestDatabase, type TestDatabase } from '../../../../../test/harness/test-db.js';

let db: TestDatabase;
const ACTOR: OperatorActor = { userId: 'usr_operator', channel: 'console', requestId: 'req-1' };
const SINCE = '2026-12-01';

beforeAll(async () => {
  db = await createTestDatabase();
  await db.pool.query(`
    INSERT INTO organizations (id, name) VALUES ('org_op_a', 'A'), ('org_op_b', 'B');
    INSERT INTO workspaces (id, org_id, name) VALUES ('ws_op_a1', 'org_op_a', 'A1'),
      ('ws_op_a2', 'org_op_a', 'A2'), ('ws_op_b', 'org_op_b', 'B');
    INSERT INTO org_plans (org_id, plan_key, limits)
      VALUES ('org_op_a', 'team', '{"runs_per_month": 5000, "members": 50}');
    INSERT INTO org_usage_daily (org_id, day, meter, value) VALUES
      ('org_op_a', '2026-11-30', 'runs', 100), ('org_op_a', '2026-12-01', 'runs', 7),
      ('org_op_a', '2026-12-02', 'runs', 5), ('org_op_a', '2026-12-02', 'steps', 40)`);
});
afterAll(async () => db.drop());

const auditOf = async (action: string) =>
  (
    await db.pool.query<{ workspace_id: string; actor_id: string; summary: unknown }>(
      `SELECT workspace_id, actor_id, summary FROM audit_events
        WHERE action = $1 AND target_id = 'org_op_a' ORDER BY id`,
      [action],
    )
  ).rows;

describe('platform operator repository (REQ-780)', () => {
  it('REQ-780: lists every org with plan, state, counts and usage since the day, nothing inside a workspace', async () => {
    const repo = createOperatorRepository(createDb(db.pool));
    const all = await repo.list(null, 50, SINCE);
    expect(all.map((o) => o.orgId)).toEqual(['org_default', 'org_op_a', 'org_op_b']);
    const a = all[1];
    expect(a).toMatchObject({
      name: 'A',
      planKey: 'team',
      limits: { runs_per_month: 5000, members: 50 },
      limitsOverride: null,
      suspendedAt: null,
      workspaces: 2,
      members: 0,
      usage: { runs: 12, steps: 40, aiSpendMicros: 0 },
    });
    expect(Object.keys(a ?? {}).sort()).toEqual(
      [
        'createdAt',
        'limits',
        'limitsOverride',
        'members',
        'name',
        'orgId',
        'planKey',
        'suspendedAt',
        'suspendedReason',
        'usage',
        'workspaces',
      ].sort(),
    );
    expect((await repo.list('org_default', 1, SINCE)).map((o) => o.orgId)).toEqual(['org_op_a']);
    expect((await repo.get('org_op_b', SINCE))?.planKey).toBeNull();
    expect(await repo.get('org_missing', SINCE)).toBeNull();
  });

  it("REQ-780: a limits override lays over the plan's limits key by key, null included, and billing keeps it", async () => {
    const repo = createOperatorRepository(createDb(db.pool));
    expect(
      await repo.setLimitsOverride('org_op_a', { runs_per_month: 9000, members: null }, ACTOR),
    ).toBe('set');
    const plan = await createOrgPlanRepository(createDb(db.pool), {
      workspaceId: 'ws_op_a2',
    }).current();
    expect(plan?.planKey).toBe('team');
    expect(plan?.limits.runs_per_month).toBe(9000);
    expect(plan?.limits.members).toBeNull();
    // A subscription change replaces the plan's own limits only.
    await db.pool.query(`UPDATE org_plans SET limits = '{"runs_per_month": 1, "workflows": 3}'
      WHERE org_id = 'org_op_a'`);
    const after = await createOrgPlanRepository(createDb(db.pool), {
      workspaceId: 'ws_op_a1',
    }).current();
    expect(after?.limits.runs_per_month).toBe(9000);
    expect(after?.limits.workflows).toBe(3);
  });

  it("REQ-780: an override change is audited in each of the org's workspaces; repeats, unknown orgs and plan-less orgs write nothing", async () => {
    const repo = createOperatorRepository(createDb(db.pool));
    const before = (await auditOf('org_limits_overridden')).length;
    expect(await repo.setLimitsOverride('org_op_a', { workflows: 2 }, ACTOR)).toBe('set');
    expect(await repo.setLimitsOverride('org_op_a', { workflows: 2 }, ACTOR)).toBe('unchanged');
    expect(await repo.setLimitsOverride('org_missing', { workflows: 2 }, ACTOR)).toBe(
      'unknown_org',
    );
    expect(await repo.setLimitsOverride('org_op_b', { workflows: 2 }, ACTOR)).toBe('no_plan');
    const rows = await auditOf('org_limits_overridden');
    expect(rows.length - before).toBe(2);
    expect(
      rows
        .slice(-2)
        .map((r) => r.workspace_id)
        .sort(),
    ).toEqual(['ws_op_a1', 'ws_op_a2']);
    expect(rows.at(-1)).toMatchObject({
      actor_id: 'usr_operator',
      summary: { operator: true, after: { workflows: 2 } },
    });
    expect(await repo.setLimitsOverride('org_op_a', null, ACTOR)).toBe('set');
    expect((await repo.get('org_op_a', SINCE))?.limitsOverride).toBeNull();
  });

  it('REQ-780: suspend and unsuspend change state once, audited in the org, and the scope reads its own org only', async () => {
    const repo = createOperatorRepository(createDb(db.pool));
    expect(await repo.setSuspended('org_op_a', 'abuse report 42', ACTOR)).toBe('suspended');
    expect(await repo.setSuspended('org_op_a', 'again', ACTOR)).toBe('unchanged');
    expect(await repo.setSuspended('org_missing', 'x', ACTOR)).toBe('unknown_org');
    const got = await repo.get('org_op_a', SINCE);
    expect(got?.suspendedReason).toBe('abuse report 42');
    expect(got?.suspendedAt).toBeInstanceOf(Date);
    const susp = (ws: string) =>
      createOrgSuspensionRepository(createDb(db.pool), { workspaceId: ws }).suspendedSince();
    expect(await susp('ws_op_a2')).toBeInstanceOf(Date);
    expect(await susp('ws_op_b')).toBeNull();
    const suspended = await auditOf('org_suspended');
    expect(suspended.map((r) => r.workspace_id).sort()).toEqual(['ws_op_a1', 'ws_op_a2']);
    expect(suspended[0]?.summary).toEqual({ operator: true, reason: 'abuse report 42' });
    expect(await repo.setSuspended('org_op_a', null, ACTOR)).toBe('unsuspended');
    expect(await repo.setSuspended('org_op_a', null, ACTOR)).toBe('unchanged');
    expect(await susp('ws_op_a1')).toBeNull();
    expect(await auditOf('org_unsuspended')).toHaveLength(2);
  });

  it("REQ-780: the api role reads only its own org's suspension and writes none; the worker reads none", async () => {
    await db.pool.query(`INSERT INTO org_suspensions (org_id, reason, suspended_by)
      VALUES ('org_op_b', 'test', 'usr_operator')`);
    const client = await db.pool.connect();
    try {
      await client.query('BEGIN');
      await client.query('SET LOCAL ROLE relay_api');
      expect((await client.query('SELECT org_id FROM org_suspensions')).rowCount).toBe(0);
      await client.query("SELECT set_config('relay.workspace_id', 'ws_op_b', true)");
      expect((await client.query('SELECT org_id FROM org_suspensions')).rows).toEqual([
        { org_id: 'org_op_b' },
      ]);
      await expect(
        client.query(`DELETE FROM org_suspensions WHERE org_id = 'org_op_b'`),
      ).rejects.toMatchObject({ code: '42501' });
      await client.query('ROLLBACK');
      await client.query('BEGIN');
      await client.query('SET LOCAL ROLE relay_worker');
      await expect(client.query('SELECT 1 FROM org_suspensions')).rejects.toMatchObject({
        code: '42501',
      });
      await client.query('ROLLBACK');
      const fns = await client.query<{ role: string; ok: boolean }>(
        `SELECT r AS role, bool_and(has_function_privilege(r, f, 'EXECUTE')) AS ok
           FROM unnest(ARRAY['relay_api', 'relay_worker', 'relay_purge']) r,
                unnest(ARRAY['relay_operator_orgs(text, text, integer, date)',
                  'relay_operator_set_limits(text, jsonb, text, text, text)',
                  'relay_operator_suspend(text, boolean, text, text, text, text)']) f
          GROUP BY r ORDER BY r`,
      );
      expect(fns.rows).toEqual([
        { role: 'relay_api', ok: true },
        { role: 'relay_purge', ok: false },
        { role: 'relay_worker', ok: false },
      ]);
    } finally {
      await client.query('ROLLBACK');
      client.release();
      await db.pool.query(`DELETE FROM org_suspensions WHERE org_id = 'org_op_b'`);
    }
  });
});
