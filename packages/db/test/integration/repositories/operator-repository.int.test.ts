import { randomBytes } from 'node:crypto';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PLAN_LIMIT_KEYS, planLimitsSchema, REQUEST_LIMIT_KEYS } from '@relay/engine';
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
        'supportActive',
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

  it('REQ-780: the set-limits function takes exactly the REQ-750 plan limit keys, each a whole number or null', async () => {
    const def = await db.pool.query<{ def: string }>(
      `SELECT pg_get_functiondef('relay_operator_set_limits(text, jsonb, text, text, text)'::regprocedure) AS def`,
    );
    const list = /allowed CONSTANT text\[\] := ARRAY\[([^\]]+)\]/.exec(def.rows[0]?.def ?? '')?.[1];
    const sqlKeys = (list ?? '').split(',').map((k) => k.trim().replace(/^'|'$/g, ''));
    expect(sqlKeys.sort()).toEqual([...PLAN_LIMIT_KEYS].sort());
    // The function checks counts only; a boolean or other kind of limit needs it changed too.
    for (const key of PLAN_LIMIT_KEYS) {
      const shape = planLimitsSchema.shape[key];
      expect(
        [null, 1, true, 1.5].map((v) => shape.safeParse(v).success),
        key,
      ).toEqual([true, true, false, false]);
    }
    const repo = createOperatorRepository(createDb(db.pool));
    const every = Object.fromEntries(
      PLAN_LIMIT_KEYS.map((k) => [k, k === 'retention_days' ? 1 : 0]),
    );
    expect(await repo.setLimitsOverride('org_op_a', every, ACTOR)).toBe('set');
    await repo.setLimitsOverride('org_op_a', null, ACTOR);
  });

  it('REQ-780: the definer functions refuse bad input with 22023 and change nothing', async () => {
    const call = (override: unknown, actor = 'usr_operator', channel = 'console') =>
      db.pool.query(`SELECT relay_operator_set_limits('org_op_a', $1::jsonb, $2, $3, 'req-bad')`, [
        JSON.stringify(override),
        actor,
        channel,
      ]);
    const before = (await auditOf('org_limits_overridden')).length;
    for (const bad of [
      { runs: 1 },
      { members: -1 },
      { workflows: 1.5 },
      { workflows: '5' },
      { workflows: true },
      { retention_days: 0 },
      { retention_days: 3651 },
      { storage_bytes: 9007199254740992 },
      [1],
    ]) {
      await expect(call(bad), JSON.stringify(bad)).rejects.toMatchObject({ code: '22023' });
    }
    await expect(call({ workflows: 1 }, 'operator')).rejects.toMatchObject({ code: '22023' });
    await expect(call({ workflows: 1 }, 'usr_op', 'system')).rejects.toMatchObject({
      code: '22023',
    });
    await expect(
      db.pool.query(
        `SELECT relay_operator_suspend('org_op_a', true, 'x', 'key_1', 'console', 'req-bad')`,
      ),
    ).rejects.toMatchObject({ code: '22023' });
    await expect(
      db.pool.query(
        `SELECT relay_operator_suspend('org_op_a', true, 'x', 'usr_op', 'scheduler', 'req-bad')`,
      ),
    ).rejects.toMatchObject({ code: '22023' });
    expect((await auditOf('org_limits_overridden')).length).toBe(before);
    const repo = createOperatorRepository(createDb(db.pool));
    expect((await repo.get('org_op_a', SINCE))?.suspendedAt).toBeNull();
  });

  it('REQ-780: a page of 200 plus one more comes back whole, so the caller can tell another follows', async () => {
    const ids = Array.from({ length: 205 }, (_, i) => `org_page_${String(i).padStart(3, '0')}`);
    await db.pool.query(
      `INSERT INTO organizations (id, name) SELECT id, id FROM unnest($1::text[]) id`,
      [ids],
    );
    try {
      const repo = createOperatorRepository(createDb(db.pool));
      expect(await repo.list('org_page', 201, SINCE)).toHaveLength(201);
      expect(await repo.list('org_page', 1000, SINCE)).toHaveLength(201);
      expect(await repo.list('org_page', 0, SINCE)).toHaveLength(1);
    } finally {
      await db.pool.query(`DELETE FROM organizations WHERE id = ANY($1::text[])`, [ids]);
    }
  });

  it('REQ-780: the set-limits function takes the REQ-756 request limits, 1 to 1,000,000 or null, and refuses the rest with 22023', async () => {
    const def = await db.pool.query<{ def: string }>(
      `SELECT pg_get_functiondef('relay_operator_set_limits(text, jsonb, text, text, text)'::regprocedure) AS def`,
    );
    const list = /request_keys CONSTANT text\[\] := ARRAY\[([^\]]+)\]/.exec(
      def.rows[0]?.def ?? '',
    )?.[1];
    const sqlKeys = (list ?? '').split(',').map((k) => k.trim().replace(/^'|'$/g, ''));
    expect(sqlKeys.sort()).toEqual([...REQUEST_LIMIT_KEYS].sort());
    const repo = createOperatorRepository(createDb(db.pool));
    const before = (await auditOf('org_limits_overridden')).length;
    for (const bad of [0, 1_000_001, 1.5, '5', true]) {
      for (const key of REQUEST_LIMIT_KEYS) {
        expect(planLimitsSchema.shape[key].safeParse(bad).success).toBe(false);
        await expect(
          db.pool.query(
            `SELECT relay_operator_set_limits('org_op_a', $1::jsonb, 'usr_op', 'console', 'r')`,
            [JSON.stringify({ [key]: bad })],
          ),
          `${key}=${String(bad)}`,
        ).rejects.toMatchObject({ code: '22023' });
      }
    }
    expect((await auditOf('org_limits_overridden')).length).toBe(before);
    for (const good of [1, 1_000_000, null]) {
      const override = { requests_per_window: good, api_key_requests_per_window: good };
      expect(await repo.setLimitsOverride('org_op_a', override, ACTOR)).toBe('set');
    }
    expect((await auditOf('org_limits_overridden')).at(-1)).toMatchObject({
      summary: {
        operator: true,
        before: { requests_per_window: 1_000_000 },
        after: { requests_per_window: null },
      },
    });
    await repo.setLimitsOverride('org_op_a', null, ACTOR);
  });

  it("REQ-756: an org's request limits read with the operator's override first, then the plan's, else unset for the install's default", async () => {
    await db.pool.query(`
      INSERT INTO organizations (id, name) VALUES ('org_op_r', 'R');
      INSERT INTO workspaces (id, org_id, name) VALUES ('ws_op_r', 'org_op_r', 'R');
      INSERT INTO org_plans (org_id, plan_key, limits) VALUES ('org_op_r', 'free',
        '{"requests_per_window": 1200, "api_key_requests_per_window": 300}')`);
    const plans = createOrgPlanRepository(createDb(db.pool), { workspaceId: 'ws_op_r' });
    const repo = createOperatorRepository(createDb(db.pool));
    const read = async () => planLimitsSchema.parse((await plans.orgLimits())?.limits);
    expect(await read()).toMatchObject({
      requests_per_window: 1200,
      api_key_requests_per_window: 300,
    });
    await repo.setLimitsOverride('org_op_r', { requests_per_window: 40 }, ACTOR);
    expect(await read()).toMatchObject({
      requests_per_window: 40,
      api_key_requests_per_window: 300,
    });
    // Null in the override wins too: the key falls to RELAY_RATE_ORG, not back to the plan.
    await repo.setLimitsOverride('org_op_r', { requests_per_window: null }, ACTOR);
    expect((await read()).requests_per_window).toBeNull();
    await repo.setLimitsOverride('org_op_r', null, ACTOR);
    expect((await read()).requests_per_window).toBe(1200);
    await db.pool.query(`DELETE FROM org_plans WHERE org_id = 'org_op_r'`);
    expect(await plans.orgLimits()).toEqual({ orgId: 'org_op_r', limits: null });
  });

  it("REQ-781: the org detail carries the org's active grant ending last, read in the same statement, and never another org's or an ended one", async () => {
    const repo = createOperatorRepository(createDb(db.pool));
    expect((await repo.get('org_op_b', SINCE))?.activeGrant).toBeNull();
    await db.pool.query(`
      INSERT INTO support_grants (id, org_id, granted_by, created_at, expires_at) VALUES
        ('sgr_op-expired', 'org_op_b', 'usr_owner', now() - interval '2 days', now() - interval '1 day');
      INSERT INTO support_grants (id, org_id, granted_by, expires_at, revoked_at, revoked_by) VALUES
        ('sgr_op-revoked', 'org_op_b', 'usr_owner', now() + interval '5 days', now(), 'usr_owner');
      INSERT INTO support_grants (id, org_id, granted_by, expires_at) VALUES
        ('sgr_op-short', 'org_op_b', 'usr_owner', now() + interval '1 hour'),
        ('sgr_op-long', 'org_op_b', 'usr_admin', now() + interval '2 days')`);
    const b = await repo.get('org_op_b', SINCE);
    expect(b?.activeGrant).toMatchObject({ id: 'sgr_op-long', grantedBy: 'usr_admin' });
    const hours =
      ((b?.activeGrant?.expiresAt.getTime() ?? 0) - (b?.activeGrant?.createdAt.getTime() ?? 0)) /
      3_600_000;
    expect(hours).toBeCloseTo(48, 3);
    expect(Object.keys(b?.activeGrant ?? {}).sort()).toEqual(
      ['createdAt', 'expiresAt', 'grantedBy', 'id'].sort(),
    );
    expect(b?.planKey).toBeNull();
    // org_op_a's detail never shows org_op_b's grant; the list carries no grant at all.
    expect((await repo.get('org_op_a', SINCE))?.activeGrant).toBeNull();
    expect((await repo.list(null, 50, SINCE)).every((o) => !('activeGrant' in o))).toBe(true);
    await db.pool.query(`UPDATE support_grants SET revoked_at = now(), revoked_by = 'usr_owner'
      WHERE org_id = 'org_op_b' AND revoked_at IS NULL`);
    expect((await repo.get('org_op_b', SINCE))?.activeGrant).toBeNull();
    expect(await repo.get('org_missing', SINCE)).toBeNull();
  });

  it('REQ-781: only the api role may run relay_operator_active_grant, a definer function with a pinned path', async () => {
    const fn = 'relay_operator_active_grant(text)';
    const res = await db.pool.query<{ role: string; ok: boolean }>(
      `SELECT r AS role, has_function_privilege(r, $1, 'EXECUTE') AS ok
         FROM unnest(ARRAY['relay_api', 'relay_worker', 'relay_purge', 'public']) r ORDER BY r`,
      [fn],
    );
    expect(res.rows).toEqual([
      { role: 'public', ok: false },
      { role: 'relay_api', ok: true },
      { role: 'relay_purge', ok: false },
      { role: 'relay_worker', ok: false },
    ]);
    const def = await db.pool.query<{ definer: boolean; config: string[] | null }>(
      `SELECT prosecdef AS definer, proconfig AS config FROM pg_proc WHERE oid = $1::regprocedure`,
      [fn],
    );
    expect(def.rows[0]?.definer).toBe(true);
    expect(def.rows[0]?.config?.some((c) => c.startsWith('search_path=pg_catalog'))).toBe(true);
  });
});

describe('support grant history and the list badge (REQ-781)', () => {
  // Through a real relay_api login with no workspace set, as the operator's routes run.
  let apiPool: pg.Pool;
  beforeAll(async () => {
    const login = `relay_gh_${randomBytes(5).toString('hex')}`;
    const password = randomBytes(16).toString('hex');
    await db.pool.query(`CREATE ROLE ${login} LOGIN PASSWORD '${password}' IN ROLE relay_api`);
    const url = new URL(db.url);
    url.username = login;
    url.password = password;
    apiPool = new pg.Pool({ connectionString: url.toString(), max: 2 });
    apiPool.on('error', () => undefined);
    await db.pool.query(`
      INSERT INTO organizations (id, name) VALUES ('org_gh_a', 'GH A'), ('org_gh_b', 'GH B'),
        ('org_gh_c', 'GH C');
      INSERT INTO workspaces (id, org_id, name) VALUES ('ws_gh_a', 'org_gh_a', 'GH A');
      INSERT INTO support_grants (id, org_id, granted_by, created_at, expires_at) VALUES
        ('sgr_gh-expired', 'org_gh_a', 'usr_owner', now() - interval '3 days', now() - interval '2 days');
      INSERT INTO support_grants (id, org_id, granted_by, created_at, expires_at, revoked_at, revoked_by) VALUES
        ('sgr_gh-revoked', 'org_gh_a', 'usr_admin', now() - interval '2 days', now() + interval '1 day',
         now() - interval '1 day', 'usr_owner');
      INSERT INTO support_grants (id, org_id, granted_by, created_at, expires_at) VALUES
        ('sgr_gh-active', 'org_gh_a', 'usr_owner', now() - interval '1 hour', now() + interval '5 hours'),
        ('sgr_gh-b-expired', 'org_gh_b', 'usr_b', now() - interval '3 days', now() - interval '2 days');
      INSERT INTO support_grants (id, org_id, granted_by, expires_at, revoked_at, revoked_by) VALUES
        ('sgr_gh-b-revoked', 'org_gh_b', 'usr_b', now() + interval '1 day', now(), 'usr_b');
      INSERT INTO support_grants (id, org_id, granted_by, created_at, expires_at, revoked_at, revoked_by) VALUES
        ('sgr_gh-b-both', 'org_gh_b', 'usr_b', now() - interval '2 days', now() - interval '1 day',
         now() - interval '12 hours', 'usr_b');
      INSERT INTO support_grants (id, org_id, granted_by, expires_at) VALUES
        ('sgr_gh-c-active', 'org_gh_c', 'usr_c', now() + interval '1 day')`);
  });
  afterAll(async () => apiPool.end());
  // The first page, which no cursor can refuse.
  const firstPage = async (orgId: string, limit: number) => {
    const rows = await createOperatorRepository(createDb(apiPool)).grantHistory(orgId, limit);
    if (rows === 'unknown_cursor') throw new Error(rows);
    return rows;
  };

  it("REQ-781: the grant history lists the org's grants newest first in every state, and never another org's", async () => {
    const a = await firstPage('org_gh_a', 50);
    expect(a?.map((g) => g.id)).toEqual(['sgr_gh-active', 'sgr_gh-revoked', 'sgr_gh-expired']);
    // The state comes from the database clock; revoked wins over expired.
    expect(a?.map((g) => g.state)).toEqual(['active', 'revoked', 'expired']);
    expect(a?.[1]).toMatchObject({ grantedBy: 'usr_admin' });
    expect(a?.[1]?.revokedAt).toBeInstanceOf(Date);
    expect(a?.[0]).toMatchObject({ grantedBy: 'usr_owner', revokedAt: null });
    // The revoker never leaves the database through this read.
    expect(Object.keys(a?.[0] ?? {}).sort()).toEqual(
      ['createdAt', 'expiresAt', 'grantedBy', 'id', 'revokedAt', 'state'].sort(),
    );
    const cols = await apiPool.query<{ c: string }>(
      "SELECT jsonb_object_keys(to_jsonb(h)) AS c FROM relay_operator_grant_history('org_gh_a', 1) h",
    );
    expect(cols.rows.map((r) => r.c)).not.toContain('revoked_by');
    expect((await firstPage('org_gh_b', 50))?.map((g) => [g.id, g.state])).toEqual([
      ['sgr_gh-b-revoked', 'revoked'],
      ['sgr_gh-b-both', 'revoked'],
      ['sgr_gh-b-expired', 'expired'],
    ]);
    // An org with no grant has an empty history; an unknown org has none at all.
    expect(await firstPage('org_op_a', 50)).toEqual([]);
    expect(await firstPage('org_missing', 50)).toBeNull();
  });

  it('REQ-781: the history is at most the limit asked, clamped to 1 to 100, ties broken by id', async () => {
    await db.pool.query(`
      INSERT INTO organizations (id, name) VALUES ('org_gh_many', 'Many');
      INSERT INTO support_grants (id, org_id, granted_by, created_at, expires_at)
        SELECT 'sgr_gh-many-' || lpad(i::text, 3, '0'), 'org_gh_many', 'usr_m',
               now() - interval '5 days', now() - interval '4 days'
          FROM generate_series(1, 105) i`);
    const call = async (limit: number) =>
      (
        await apiPool.query<{ grant_id: string }>(
          'SELECT grant_id FROM relay_operator_grant_history($1, $2)',
          ['org_gh_many', limit],
        )
      ).rows.map((r) => r.grant_id);
    expect(await call(3)).toEqual(['sgr_gh-many-105', 'sgr_gh-many-104', 'sgr_gh-many-103']);
    expect(await call(0)).toEqual(['sgr_gh-many-105']);
    expect(await call(-5)).toHaveLength(1);
    expect(await call(1000)).toHaveLength(100);
    expect(await firstPage('org_gh_many', 100)).toHaveLength(100);
    expect((await firstPage('org_gh_many', 2))?.map((g) => g.id)).toEqual([
      'sgr_gh-many-105',
      'sgr_gh-many-104',
    ]);
  });

  it("REQ-781: paging by cursor walks the org's whole history in order, with no gap, repeat or other org's grant", async () => {
    // The oldest 30 share a creation time, so the id alone orders them across the 80th row.
    await db.pool.query(`
      INSERT INTO organizations (id, name) VALUES ('org_gh_page', 'Page');
      INSERT INTO support_grants (id, org_id, granted_by, created_at, expires_at)
        SELECT 'sgr_gh-page-' || lpad(i::text, 3, '0'), 'org_gh_page', 'usr_p',
               now() - interval '6 days' + greatest(i, 30) * interval '1 minute',
               now() - interval '5 days'
          FROM generate_series(1, 105) i`);
    const want = (
      await db.pool.query<{ id: string }>(`SELECT id FROM support_grants
        WHERE org_id = 'org_gh_page' ORDER BY created_at DESC, id DESC`)
    ).rows.map((r) => r.id);
    const repo = createOperatorRepository(createDb(apiPool));
    const seen: string[] = [];
    let after: string | null = null;
    for (let page = 0; page < 10; page += 1) {
      const rows = await repo.grantHistory('org_gh_page', 40, after);
      if (rows === null || rows === 'unknown_cursor') throw new Error(String(rows));
      if (rows.length === 0) break;
      seen.push(...rows.map((g) => g.id));
      after = rows.at(-1)?.id ?? null;
    }
    expect(seen).toHaveLength(105);
    expect(seen).toEqual(want);
    // A grant of another org, or none at all, can't place a page; an unknown org stays unknown.
    expect(await repo.grantHistory('org_gh_page', 40, 'sgr_gh-active')).toBe('unknown_cursor');
    expect(await repo.grantHistory('org_gh_page', 40, 'sgr_gh-none')).toBe('unknown_cursor');
    expect(await repo.grantHistory('org_missing', 40, 'sgr_gh-page-001')).toBeNull();
    const call = async (limit: number) =>
      (
        await apiPool.query('SELECT * FROM relay_operator_grant_page($1, NULL, $2)', [
          'org_gh_page',
          limit,
        ])
      ).rowCount;
    expect([await call(0), await call(1000)]).toEqual([1, 101]);
  });

  it('REQ-781: the active-ids function returns only orgs with an unexpired, unrevoked grant, and the list marks them', async () => {
    const active = await apiPool.query<{ org_id: string }>(
      `SELECT org_id FROM relay_operator_grant_active($1::text[]) ORDER BY org_id`,
      [['org_gh_a', 'org_gh_b', 'org_gh_c', 'org_op_a', 'org_missing']],
    );
    expect(active.rows).toEqual([{ org_id: 'org_gh_a' }, { org_id: 'org_gh_c' }]);
    const none = await apiPool.query(`SELECT org_id FROM relay_operator_grant_active('{}')`);
    expect(none.rows).toEqual([]);
    const repo = createOperatorRepository(createDb(apiPool));
    const page = await repo.list('org_gh', 3, SINCE);
    expect(page.map((o) => [o.orgId, o.supportActive])).toEqual([
      ['org_gh_a', true],
      ['org_gh_b', false],
      ['org_gh_c', true],
    ]);
    await db.pool.query(`UPDATE support_grants SET revoked_at = now(), revoked_by = 'usr_c'
      WHERE id = 'sgr_gh-c-active'`);
    expect((await repo.list('org_gh_b', 1, SINCE)).map((o) => o.supportActive)).toEqual([false]);
  });

  it('REQ-781: the api role runs both functions but reads no grant directly; no other role may run them', async () => {
    expect((await apiPool.query('SELECT id FROM support_grants')).rowCount).toBe(0);
    const fns = [
      'relay_operator_grant_history(text, integer)',
      'relay_operator_grant_active(text[])',
      'relay_operator_grant_page(text, text, integer)',
    ];
    for (const fn of fns) {
      const res = await db.pool.query<{ role: string; ok: boolean }>(
        `SELECT r AS role, has_function_privilege(r, $1, 'EXECUTE') AS ok
           FROM unnest(ARRAY['relay_api', 'relay_worker', 'relay_purge', 'public']) r ORDER BY r`,
        [fn],
      );
      expect(res.rows, fn).toEqual([
        { role: 'public', ok: false },
        { role: 'relay_api', ok: true },
        { role: 'relay_purge', ok: false },
        { role: 'relay_worker', ok: false },
      ]);
      const def = await db.pool.query<{ definer: boolean; volatile: string; config: string[] }>(
        `SELECT prosecdef AS definer, provolatile AS volatile, proconfig AS config
           FROM pg_proc WHERE oid = $1::regprocedure`,
        [fn],
      );
      expect(def.rows[0]?.definer, fn).toBe(true);
      expect(def.rows[0]?.volatile, fn).toBe('s');
      expect(
        def.rows[0]?.config.some((c) => c.startsWith('search_path=pg_catalog')),
        fn,
      ).toBe(true);
    }
  });
});
