import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  createDb,
  createPlanUsageRepository,
  createUnitOfWork,
  type PlanUsageMetric,
} from '@relay/db';
import { insertWorkflow, newRunId } from '../../../../../test/harness/builders.js';
import { createTestDatabase, type TestDatabase } from '../../../../../test/harness/test-db.js';

const DAY_MS = 86_400_000;
const isoDay = (ms: number) => new Date(ms).toISOString().slice(0, 10);
let db: TestDatabase;
let countedDays = 0;
// Whether the run a second before the live window is still this month (not on the 1st).
let earlierThisMonth = 0;

async function run(workspaceId: string, at: Date): Promise<void> {
  const wf = await insertWorkflow(db.pool, { workspaceId });
  await db.pool.query(
    `INSERT INTO runs (id, workflow_id, definition_snapshot, trigger_type, input, trace_id,
                       workspace_id, created_at)
     SELECT $1, w.id, w.definition, 'manual', '{}', $2, $3, $4 FROM workflows w WHERE w.id = $5`,
    [newRunId(), randomBytes(16).toString('hex'), workspaceId, at, wf],
  );
}

const usedIn = (workspaceId: string, metric: PlanUsageMetric, counters = true) =>
  createUnitOfWork(createDb(db.pool), (ex) => createPlanUsageRepository(ex, { counters }), {
    workspaceId,
  })
    .transaction(async (plan) => ({ ok: true, used: await plan.used(metric) }))
    .then((res) => res.used);

beforeAll(async () => {
  db = await createTestDatabase();
  await db.pool.query(`INSERT INTO organizations (id, name) VALUES ('org_p', 'P'), ('org_q', 'Q');
    INSERT INTO workspaces (id, org_id, name) VALUES ('ws_p1', 'org_p', 'P1'),
      ('ws_p2', 'org_p', 'P2'), ('ws_q1', 'org_q', 'Q1');
    INSERT INTO users (id, email) VALUES ('usr_p1', 'p1@example.test'), ('usr_p2', 'p2@example.test'),
      ('usr_q1', 'q1@example.test');
    INSERT INTO org_memberships (user_id, org_id, role) VALUES ('usr_p1', 'org_p', 'owner'),
      ('usr_p2', 'org_p', 'member'), ('usr_q1', 'org_q', 'owner')`);
  // A counter of 10 runs on every day from the last of the previous month to today: only days
  // of this month before yesterday count, the rest is the live count's or another month's.
  // Today is the database's, as the function reads it, so a run near midnight can't disagree.
  const clock = await db.pool.query<{ now: Date }>('SELECT now() AS now');
  const now = (clock.rows[0] ?? { now: new Date() }).now.getTime();
  const today = Date.parse(isoDay(now));
  const monthStart = Date.parse(`${isoDay(now).slice(0, 8)}01`);
  const live = Math.max(monthStart, today - DAY_MS);
  for (let d = monthStart - DAY_MS; d <= today; d += DAY_MS) {
    await db.pool.query(
      `INSERT INTO org_usage_daily (org_id, day, meter, value) VALUES ('org_p', $1, 'runs', 10),
         ('org_q', $1, 'runs', 1000)`,
      [isoDay(d)],
    );
    if (d >= monthStart && d < live) countedDays += 1;
  }
  if (live > monthStart) earlierThisMonth = 1;
  await run('ws_p1', new Date(now));
  await run('ws_p2', new Date(live));
  // Before the live window: the counters hold it, so it isn't counted twice.
  await run('ws_p1', new Date(live - 1000));
  await run('ws_q1', new Date(now));
});
afterAll(async () => db.drop());

describe('plan usage (REQ-752)', () => {
  it("REQ-752: runs this month are the counters before yesterday plus a live count of the org's runs since", async () => {
    expect(await usedIn('ws_p1', 'runs')).toBe(countedDays * 10 + 2);
    expect(await usedIn('ws_p2', 'runs')).toBe(countedDays * 10 + 2);
  });

  it("REQ-752: with metering off, runs this month are a live count of the org's whole month and no counter", async () => {
    expect(await usedIn('ws_p1', 'runs', false)).toBe(2 + earlierThisMonth);
    expect(await usedIn('ws_q1', 'runs', false)).toBe(1);
  });

  it("REQ-752: workflows, members and workspaces count across the org's workspaces only", async () => {
    expect(await usedIn('ws_p2', 'workflows')).toBe(3);
    expect(await usedIn('ws_p2', 'members')).toBe(2);
    expect(await usedIn('ws_p2', 'workspaces')).toBe(2);
    expect(await usedIn('ws_q1', 'workflows')).toBe(1);
  });

  it('REQ-752: the api role reads only its own org through the function; the worker cannot call it', async () => {
    const client = await db.pool.connect();
    try {
      await client.query('BEGIN');
      await client.query('SET LOCAL ROLE relay_api');
      await expect(client.query(`SELECT relay_plan_usage('workflows')`)).rejects.toMatchObject({
        code: '42501',
      });
      await client.query('ROLLBACK');
      await client.query('BEGIN');
      await client.query('SET LOCAL ROLE relay_api');
      await client.query("SELECT set_config('relay.workspace_id', 'ws_q1', true)");
      const res = await client.query(`SELECT relay_plan_usage('workspaces') AS n`);
      expect(res.rows).toEqual([{ n: '1' }]);
      await client.query('ROLLBACK');
      await client.query('BEGIN');
      await client.query('SET LOCAL ROLE relay_worker');
      await client.query("SELECT set_config('relay.workspace_id', 'ws_q1', true)");
      await expect(client.query(`SELECT relay_plan_usage('runs')`)).rejects.toMatchObject({
        code: '42501',
      });
    } finally {
      await client.query('ROLLBACK');
      client.release();
    }
  });

  it('REQ-752: members are each person in the org once, those reached only through a workspace role included', async () => {
    await db.pool.query(`INSERT INTO organizations (id, name) VALUES ('org_r', 'R');
      INSERT INTO workspaces (id, org_id, name) VALUES ('ws_r1', 'org_r', 'R1'), ('ws_r2', 'org_r', 'R2');
      INSERT INTO users (id, email) VALUES ('usr_r1', 'r1@example.test'), ('usr_r2', 'r2@example.test');
      INSERT INTO org_memberships (user_id, org_id, role) VALUES ('usr_r1', 'org_r', 'owner');
      INSERT INTO workspace_memberships (workspace_id, user_id, role) VALUES
        ('ws_r1', 'usr_r1', 'owner'), ('ws_r2', 'usr_r1', 'owner'),
        ('ws_r1', 'usr_r2', 'viewer'), ('ws_r2', 'usr_r2', 'viewer'),
        ('ws_r2', 'usr_q1', 'viewer')`);
    // usr_r1 by org role and two workspaces, usr_r2 and usr_q1 by workspace roles alone.
    expect(await usedIn('ws_r1', 'members')).toBe(3);
    // Org Q's own count doesn't take in its owner's workspace role in R.
    expect(await usedIn('ws_q1', 'members')).toBe(1);
  });

  it("REQ-752: whether a user already counts is answered for the transaction's org only, to the api role only", async () => {
    const counted = (workspaceId: string, userId: string) =>
      createUnitOfWork(
        createDb(db.pool),
        (ex) => createPlanUsageRepository(ex, { counters: false }),
        {
          workspaceId,
        },
      )
        .transaction(async (plan) => ({ ok: true, counted: await plan.memberCounted(userId) }))
        .then((res) => res.counted);
    expect(await counted('ws_p1', 'usr_p2')).toBe(true);
    expect(await counted('ws_p1', 'usr_q1')).toBe(false);
    expect(await counted('ws_r1', 'usr_r2')).toBe(true);
    expect(await counted('ws_r1', 'usr_q1')).toBe(true);
    expect(await counted('ws_q1', 'usr_r2')).toBe(false);
    const client = await db.pool.connect();
    try {
      await client.query('BEGIN');
      await client.query('SET LOCAL ROLE relay_api');
      await expect(
        client.query(`SELECT relay_plan_member_counted('usr_p1')`),
      ).rejects.toMatchObject({ code: '42501' });
      await client.query('ROLLBACK');
      await client.query('BEGIN');
      await client.query('SET LOCAL ROLE relay_worker');
      await client.query("SELECT set_config('relay.workspace_id', 'ws_p1', true)");
      await expect(
        client.query(`SELECT relay_plan_member_counted('usr_p1')`),
      ).rejects.toMatchObject({ code: '42501' });
    } finally {
      await client.query('ROLLBACK');
      client.release();
    }
  });

  it("REQ-752: the anchor workspace is one of the org's, live first, for its owners and admins only", async () => {
    await db.pool.query(`INSERT INTO organizations (id, name) VALUES ('org_s', 'S');
      INSERT INTO workspaces (id, org_id, name, archived_at) VALUES ('ws_s0', 'org_s', 'S0', now());
      INSERT INTO workspaces (id, org_id, name) VALUES ('ws_s2', 'org_s', 'S2'), ('ws_s1', 'org_s', 'S1');
      INSERT INTO org_memberships (user_id, org_id, role) VALUES ('usr_p1', 'org_s', 'admin'),
        ('usr_p2', 'org_s', 'member');
      INSERT INTO workspace_memberships (workspace_id, user_id, role) VALUES
        ('ws_s1', 'usr_q1', 'owner')`);
    const client = await db.pool.connect();
    const anchor = async (user: string, org: string) =>
      (
        await client.query<{ id: string | null }>(
          'SELECT relay_org_anchor_workspace($1, $2) AS id',
          [user, org],
        )
      ).rows[0]?.id;
    try {
      await client.query('BEGIN');
      await client.query('SET LOCAL ROLE relay_api');
      expect(await anchor('usr_p1', 'org_s')).toBe('ws_s1');
      expect(await anchor('usr_p1', 'org_p')).toBe('ws_p1');
      // A plain member, someone with only a workspace role, and a stranger get nothing.
      expect(await anchor('usr_p2', 'org_s')).toBeNull();
      expect(await anchor('usr_q1', 'org_s')).toBeNull();
      expect(await anchor('usr_q1', 'org_p')).toBeNull();
      expect(await anchor('usr_p1', 'org_missing')).toBeNull();
    } finally {
      await client.query('ROLLBACK');
      client.release();
    }
  });
});
