import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  createBillingHoldRepository,
  createBillingRepository,
  createDb,
  type BillingEvent,
  type BillingRepository,
} from '@relay/db';
import { createTestDatabase, type TestDatabase } from '../../../../../test/harness/test-db.js';

let db: TestDatabase;
let billing: BillingRepository;
let seq = 0;

const event = (over: Partial<BillingEvent> = {}): BillingEvent => {
  seq += 1;
  return {
    eventId: `evt_${String(seq)}`,
    type: 'customer.subscription.updated',
    created: new Date(Date.UTC(2026, 11, 1, 0, seq)),
    orgId: 'org_pay',
    customerId: 'cus_A1',
    subscriptionId: 'sub_A1',
    status: 'active',
    plan: { key: 'team', limits: { runs_per_month: 50_000 } },
    ...over,
  };
};

async function row() {
  const b = await db.pool.query<{ status: string; past_due_since: Date | null }>(
    `SELECT status, past_due_since FROM org_billing WHERE org_id = 'org_pay'`,
  );
  const p = await db.pool.query<{ plan_key: string; limits: unknown }>(
    `SELECT plan_key, limits FROM org_plans WHERE org_id = 'org_pay'`,
  );
  return { billing: b.rows[0], plan: p.rows[0] };
}

beforeAll(async () => {
  db = await createTestDatabase();
  billing = createBillingRepository(createDb(db.pool));
  await db.pool
    .query(`INSERT INTO organizations (id, name) VALUES ('org_pay', 'Pay'), ('org_other', 'Other');
    INSERT INTO workspaces (id, org_id, name) VALUES ('ws_pay', 'org_pay', 'Pay')`);
});
afterAll(async () => db.drop());

describe('billing state (REQ-771, REQ-773)', () => {
  it('REQ-771: an active subscription event records the subscription and sets the org plan', async () => {
    expect(await billing.apply(event())).toBe('applied');
    expect(await row()).toEqual({
      billing: { status: 'active', past_due_since: null },
      plan: { plan_key: 'team', limits: { runs_per_month: 50_000 } },
    });
  });

  it('REQ-771: a redelivered event id is answered as a duplicate and applied once', async () => {
    const e = event({ status: 'canceled', plan: { key: 'free', limits: {} } });
    expect(await billing.apply(e)).toBe('applied');
    expect(await billing.apply({ ...e, status: 'active' })).toBe('duplicate');
    expect((await row()).billing?.status).toBe('canceled');
  });

  it('REQ-771: an event older than the last one applied is recorded as stale and changes nothing', async () => {
    const newer = event();
    const older = { ...event({ status: 'past_due' }), created: new Date(Date.UTC(2026, 10, 1)) };
    expect(await billing.apply(newer)).toBe('applied');
    expect(await billing.apply(older)).toBe('stale');
    expect((await row()).billing?.status).toBe('active');
  });

  it('REQ-773: a failing streak keeps its start through repeated past_due events and clears when paid', async () => {
    expect(await billing.apply(event({ status: 'past_due', plan: null }))).toBe('applied');
    const first = (await row()).billing?.past_due_since;
    expect(first).toBeInstanceOf(Date);
    expect(await billing.apply(event({ status: 'past_due', plan: null }))).toBe('applied');
    expect((await row()).billing?.past_due_since).toEqual(first);
    // A past_due event with no plan leaves the plan alone.
    expect((await row()).plan?.plan_key).toBe('team');
    expect(await billing.apply(event({ status: 'active', plan: null }))).toBe('applied');
    expect((await row()).billing).toEqual({ status: 'active', past_due_since: null });
  });

  it('REQ-771: two deliveries of one event at once apply it once; the other answers duplicate', async () => {
    const e = event();
    const db2 = createBillingRepository(createDb(db.pool));
    const outcomes = await Promise.all([billing.apply(e), db2.apply(e)]);
    expect(outcomes.sort()).toEqual(['applied', 'duplicate']);
  });

  it("REQ-771: events about an old subscription can't overwrite the live one", async () => {
    expect(await billing.apply(event({ subscriptionId: 'sub_A1', status: 'active' }))).toBe(
      'applied',
    );
    const old = event({
      subscriptionId: 'sub_OLD',
      status: 'canceled',
      plan: { key: 'free', limits: {} },
    });
    expect(await billing.apply(old)).toBe('superseded');
    expect(await row()).toMatchObject({
      billing: { status: 'active' },
      plan: { plan_key: 'team' },
    });
  });

  it('REQ-771: a customer or subscription already tied to another org is a mismatch and changes nothing', async () => {
    await db.pool.query(`INSERT INTO organizations (id, name) VALUES ('org_two', 'Two')`);
    expect(await billing.apply(event({ orgId: 'org_two' }))).toBe('mismatch');
    expect(await billing.apply(event({ orgId: 'org_two', customerId: 'cus_Z9' }))).toBe('mismatch');
    const two = await db.pool.query(`SELECT 1 FROM org_billing WHERE org_id = 'org_two'`);
    expect(two.rowCount).toBe(0);
  });

  it('REQ-771: two orgs claiming one new customer at once end as applied and mismatch, never an error', async () => {
    await db.pool.query(
      `INSERT INTO organizations (id, name) VALUES ('org_r1', 'R1'), ('org_r2', 'R2')`,
    );
    const outcomes = await Promise.all(
      ['org_r1', 'org_r2'].map((orgId, i) =>
        billing.apply(
          event({ orgId, customerId: 'cus_RACE', subscriptionId: `sub_R${String(i)}` }),
        ),
      ),
    );
    expect(outcomes.sort()).toEqual(['applied', 'mismatch']);
  });

  it('REQ-771: an operator-set plan is kept when the subscription changes or ends', async () => {
    await db.pool.query(`INSERT INTO organizations (id, name) VALUES ('org_ent', 'Ent');
      INSERT INTO org_plans (org_id, plan_key, limits) VALUES ('org_ent', 'contact', '{}')`);
    const ent = { orgId: 'org_ent', customerId: 'cus_ENT', subscriptionId: 'sub_ENT' };
    expect(await billing.apply(event(ent))).toBe('applied');
    expect(
      await billing.apply(event({ ...ent, status: 'canceled', plan: { key: 'free', limits: {} } })),
    ).toBe('applied');
    const plan = await db.pool.query(`SELECT plan_key FROM org_plans WHERE org_id = 'org_ent'`);
    expect(plan.rows).toEqual([{ plan_key: 'contact' }]);
  });

  it('REQ-771: billing can set only the free or team plan, always with limits', async () => {
    await expect(
      billing.apply(event({ plan: { key: 'contact', limits: {} } })),
    ).rejects.toMatchObject({ code: '23514' });
    await expect(
      db.pool.query(
        `SELECT relay_billing_apply('evt_nolimits', 't', now(), 'org_pay', 'cus_A1', 'sub_A1', 'active', 'team', null)`,
      ),
    ).rejects.toMatchObject({ code: '23514' });
  });

  it('REQ-771: an event naming an org that does not exist changes nothing and is recorded', async () => {
    expect(await billing.apply(event({ orgId: 'org_nope' }))).toBe('unknown_org');
    const seen = await db.pool.query(
      `SELECT outcome FROM stripe_events WHERE outcome = 'unknown_org'`,
    );
    expect(seen.rowCount).toBe(1);
  });

  it('REQ-771: the api role reads only its own org billing, cannot write it, and can only apply through the function', async () => {
    const client = await db.pool.connect();
    try {
      await client.query('BEGIN');
      await client.query('SET LOCAL ROLE relay_api');
      await client.query("SELECT set_config('relay.workspace_id', 'ws_pay', true)");
      expect((await client.query('SELECT org_id FROM org_billing')).rows).toEqual([
        { org_id: 'org_pay' },
      ]);
      await client.query('SAVEPOINT s');
      await expect(client.query(`UPDATE org_billing SET status = 'active'`)).rejects.toMatchObject({
        code: '42501',
      });
      await client.query('ROLLBACK TO SAVEPOINT s');
      await expect(client.query('SELECT 1 FROM stripe_events')).rejects.toMatchObject({
        code: '42501',
      });
      await client.query('ROLLBACK');
      await client.query('BEGIN');
      await client.query('SET LOCAL ROLE relay_worker');
      await expect(
        client.query(
          `SELECT relay_billing_apply('evt_w', 't', now(), 'org_pay', 'cus_A1', 'sub_A1', 'active', null, null)`,
        ),
      ).rejects.toMatchObject({ code: '42501' });
    } finally {
      await client.query('ROLLBACK');
      client.release();
    }
  });
});

describe('dunning (REQ-773)', () => {
  it('REQ-773: an org is read-only only once its past_due streak outlasts the grace, and only that org', async () => {
    await db.pool
      .query(`INSERT INTO organizations (id, name) VALUES ('org_dun', 'Dun'), ('org_ok', 'Ok');
      INSERT INTO workspaces (id, org_id, name) VALUES ('ws_dun', 'org_dun', 'Dun'), ('ws_ok', 'org_ok', 'Ok'),
        ('ws_none', 'org_other', 'None');
      INSERT INTO org_billing (org_id, status, past_due_since)
        VALUES ('org_dun', 'past_due', now() - interval '8 days'),
               ('org_ok', 'past_due', now() - interval '6 days')`);
    const hold = (ws: string) =>
      createBillingHoldRepository(createDb(db.pool), { workspaceId: ws }).readOnlySince(7);
    expect(await hold('ws_dun')).toBeInstanceOf(Date);
    expect(await hold('ws_ok')).toBeNull();
    // No billing row at all (single mode, or an org that never subscribed) is never held.
    expect(await hold('ws_none')).toBeNull();
    await db.pool.query(
      `UPDATE org_billing SET status = 'active', past_due_since = NULL WHERE org_id = 'org_dun'`,
    );
    expect(await hold('ws_dun')).toBeNull();
  });
});
