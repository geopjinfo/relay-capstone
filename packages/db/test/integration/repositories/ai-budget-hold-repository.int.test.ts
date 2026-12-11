import { LeaseLostError, type Lease } from '@relay/engine';
import type pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  createDb,
  createPool,
  createRepositories,
  createUnitOfWork,
  type HoldRequest,
  type Repositories,
  type UnitOfWork,
} from '@relay/db';
import { insertQueuedRun, insertWorkflow } from '../../../../../test/harness/builders.js';
import { createTestDatabase, type TestDatabase } from '../../../../../test/harness/test-db.js';

let db: TestDatabase;
let pool: pg.Pool;
let uow: UnitOfWork<Repositories>;
let wf: string;

beforeAll(async () => {
  db = await createTestDatabase();
  pool = createPool(
    {
      connectionString: db.url,
      max: 6,
      applicationName: 'relay-worker:test',
      statementTimeoutMs: 5_000,
      idleInTransactionTimeoutMs: 15_000,
      // 50 holds queue on one advisory lock, so the last waits well past the 2 s default for a client.
      connectionTimeoutMs: 10_000,
    },
    { onIdleClientError: () => undefined },
  );
  uow = createUnitOfWork(createDb(pool), createRepositories);
  wf = await insertWorkflow(db.pool);
  // $1 a million tokens either way: a hold in micro-dollars is its token count.
  await db.pool.query(
    `INSERT INTO ai_prices (model, effective_from, input_per_million_micros, output_per_million_micros, source)
     VALUES ('hold-model', now() - interval '1 day', 1000000, 1000000, 'test')`,
  );
});
beforeEach(async () => {
  await db.pool.query('DELETE FROM ai_cost_ledger');
  await db.pool.query('DELETE FROM ai_budgets');
  await db.pool.query('DELETE FROM ai_budget_holds');
  await db.pool.query(
    `UPDATE jobs SET state = 'done', lease_owner = NULL, lease_expires_at = NULL`,
  );
});
afterAll(async () => {
  await pool.end();
  await db.drop();
});

async function claimed(): Promise<Lease> {
  const runId = await insertQueuedRun(db.pool, { workflowId: wf });
  const c = await uow.transaction(async (r) => ({
    ok: true,
    c: await r.jobs.claimNext('w1', 30_000),
  }));
  if (c.c?.lease.runId !== runId) throw new Error('claimed the wrong run');
  return c.c.lease;
}

const req = (over: Partial<HoldRequest> = {}): HoldRequest => ({
  stepSeq: 1,
  attempt: 1,
  model: 'hold-model',
  routed: false,
  promptTokens: 300,
  completionTokens: 200,
  ttlMs: 60_000,
  ...over,
});

function hold(lease: Lease, r: HoldRequest = req()) {
  return uow.transaction(async (repos) => {
    await repos.jobs.fence(lease);
    return { ok: true, outcome: await repos.aiBudgetHolds.hold(lease, r) };
  });
}

const budget = (scope: string, workflowId: string, limit: number) =>
  db.pool.query(
    `INSERT INTO ai_budgets (workspace_id, scope, workflow_id, limit_micros) VALUES ('ws_default', $1, $2, $3)`,
    [scope, workflowId, limit],
  );

const holds = async () =>
  (
    await db.pool.query<{ run_id: string; hold_micros: string }>(
      'SELECT run_id, hold_micros FROM ai_budget_holds ORDER BY created_at',
    )
  ).rows;

describe('ai budget hold repository', () => {
  it('REQ-417: holds the priced attempt against the budgets that cover the run', async () => {
    await budget('workspace', '', 10_000);
    const lease = await claimed();
    expect((await hold(lease)).outcome).toEqual({ kind: 'held', holdMicros: '500' });
    expect(await holds()).toEqual([{ run_id: lease.runId, hold_micros: '500' }]);
  });

  it('REQ-417: a workspace with no budget, or none covering this workflow, holds nothing', async () => {
    const lease = await claimed();
    expect((await hold(lease)).outcome).toEqual({ kind: 'held', holdMicros: '0' });
    await budget('workflow', 'wf_not_this_one', 1);
    expect((await hold(lease)).outcome).toEqual({ kind: 'held', holdMicros: '0' });
    expect(await holds()).toEqual([]);
  });

  it('REQ-417: refuses naming the budget, its spend and what others hold', async () => {
    await budget('workspace', '', 10_000);
    await budget('workflow', wf, 1_000);
    await db.pool.query(
      `INSERT INTO ai_cost_ledger (workspace_id, workflow_id, run_id, step_seq, attempt, call_no,
         node_id, model_requested, model_returned, prompt_tokens, completion_tokens, cost_micros, cost_source)
       VALUES ('ws_default', $1, 'run_spent_before', 1, 1, 1, 'ai', 'm', 'm', 1, 1, 300, 'provider')`,
      [wf],
    );
    await db.pool.query(
      `INSERT INTO ai_budget_holds (run_id, step_seq, attempt, workspace_id, workflow_id, hold_micros, expires_at)
       VALUES ('run_running', 1, 1, 'ws_default', $1, 250, now() + interval '1 minute')`,
      [wf],
    );
    const lease = await claimed();
    expect((await hold(lease)).outcome).toEqual({
      kind: 'exceeded',
      scope: 'workflow',
      workflowId: wf,
      limitMicros: '1000',
      spentMicros: '300',
      heldMicros: '250',
      holdMicros: '500',
    });
  });

  it('REQ-416, REQ-417: a routed attempt holds at the dearest model priced now, an unrouted one at its own', async () => {
    // The dearest price in force: a later price replaces an earlier one, and one not yet in force
    // doesn't count.
    await db.pool.query(
      `INSERT INTO ai_prices (model, effective_from, input_per_million_micros, output_per_million_micros, source)
       VALUES ('dear-model', now() - interval '1 day', 3000000, 5000000, 'test'),
              ('dear-model', now() + interval '1 day', 90000000, 90000000, 'test'),
              ('was-dearer', now() - interval '2 days', 40000000, 40000000, 'test'),
              ('was-dearer', now() - interval '1 day', 0, 0, 'test')`,
    );
    try {
      await budget('workspace', '', 1_000);
      const lease = await claimed();
      expect((await hold(lease)).outcome).toEqual({ kind: 'held', holdMicros: '500' });
      // 300 prompt tokens at $3 and 200 completion tokens at $5 a million.
      expect((await hold(lease, req({ routed: true }))).outcome).toMatchObject({
        kind: 'exceeded',
        scope: 'workspace',
        holdMicros: '1900',
      });
      await db.pool.query('DELETE FROM ai_budgets');
      await budget('workspace', '', 2_000);
      expect((await hold(lease, req({ routed: true }))).outcome).toEqual({
        kind: 'held',
        holdMicros: '1900',
      });
      expect(await holds()).toEqual([{ run_id: lease.runId, hold_micros: '1900' }]);
    } finally {
      await db.pool.query(`DELETE FROM ai_prices WHERE model IN ('dear-model', 'was-dearer')`);
    }
  });

  it('REQ-416, REQ-417: a routed attempt never holds less than its own model', async () => {
    await db.pool.query(
      `INSERT INTO ai_prices (model, effective_from, input_per_million_micros, output_per_million_micros, source)
       VALUES ('top-model', now() - interval '1 day', 10000000, 10000000, 'test')`,
    );
    try {
      await budget('workspace', '', 10_000);
      const lease = await claimed();
      const own = req({ model: 'top-model' });
      expect((await hold(lease, own)).outcome).toEqual({ kind: 'held', holdMicros: '5000' });
      expect((await hold(lease, { ...own, routed: true })).outcome).toEqual({
        kind: 'held',
        holdMicros: '5000',
      });
    } finally {
      await db.pool.query(`DELETE FROM ai_prices WHERE model = 'top-model'`);
    }
  });

  it('REQ-417: a retry of the same attempt replaces its own hold instead of counting it twice', async () => {
    await budget('workspace', '', 600);
    const lease = await claimed();
    expect((await hold(lease)).outcome.kind).toBe('held');
    expect((await hold(lease)).outcome.kind).toBe('held');
    expect(await holds()).toHaveLength(1);
  });

  it('REQ-417: two workers can not both fit into the last of a budget', async () => {
    await budget('workspace', '', 700);
    const [a, b] = [await claimed(), await claimed()];
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let heldA: () => void = () => undefined;
    const aHeld = new Promise<void>((resolve) => {
      heldA = resolve;
    });
    // A holds and stays open; B, asking meanwhile, must wait for A's commit and then see it.
    const first = uow.transaction(async (repos) => {
      await repos.jobs.fence(a);
      const outcome = await repos.aiBudgetHolds.hold(a, req());
      heldA();
      await gate;
      return { ok: true, outcome };
    });
    await aHeld;
    let bDone = false;
    const second = hold(b).then((r) => {
      bDone = true;
      return r;
    });
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(bDone).toBe(false);
    release();
    const [ra, rb] = await Promise.all([first, second]);
    expect([ra.outcome.kind, rb.outcome.kind]).toEqual(['held', 'exceeded']);
  });

  it('REQ-427: 50 parallel holds never pass a workspace budget that fits 7', async () => {
    // Each hold is 500 micros (300 + 200 tokens at $1 a million); room for 7, one micro short of 8.
    await budget('workspace', '', 8 * 500 - 1);
    const leases: Lease[] = [];
    for (let i = 0; i < 50; i += 1) leases.push(await claimed());
    const outcomes = await Promise.all(leases.map((lease) => hold(lease)));
    const kinds = outcomes.map((o) => o.outcome.kind);
    expect(kinds.filter((k) => k === 'held')).toHaveLength(7);
    expect(kinds.filter((k) => k === 'exceeded')).toHaveLength(43);
    const rows = await holds();
    expect(rows).toHaveLength(7);
    expect(rows.reduce((sum, r) => sum + Number(r.hold_micros), 0)).toBe(3_500);
  }, 60_000);

  it('REQ-417: release drops the hold, and a stale lease can hold nothing', async () => {
    await budget('workspace', '', 10_000);
    const lease = await claimed();
    await hold(lease);
    await uow.transaction(async (repos) => {
      await repos.jobs.fence(lease);
      await repos.aiBudgetHolds.release(lease, 1, 1);
      return { ok: true };
    });
    expect(await holds()).toEqual([]);
    const stale = { ...lease, leaseVersion: lease.leaseVersion + 1 };
    await expect(
      uow.transaction(async (repos) => ({
        ok: true,
        outcome: await repos.aiBudgetHolds.hold(stale, req()),
      })),
    ).rejects.toBeInstanceOf(LeaseLostError);
  });

  it('REQ-417: the table refuses a negative hold', async () => {
    await expect(
      db.pool.query(
        `INSERT INTO ai_budget_holds (run_id, step_seq, attempt, workspace_id, workflow_id, hold_micros, expires_at)
         VALUES ('r', 1, 1, 'ws_default', 'wf', -1, now())`,
      ),
    ).rejects.toThrow(/check constraint/);
  });
});
