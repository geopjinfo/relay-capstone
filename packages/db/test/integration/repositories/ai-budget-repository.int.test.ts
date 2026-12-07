import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  createDb,
  createPool,
  createRepositories,
  createUnitOfWork,
  type Repositories,
  type UnitOfWork,
} from '@relay/db';
import { insertWorkflow } from '../../../../../test/harness/builders.js';
import { createTestDatabase, type TestDatabase } from '../../../../../test/harness/test-db.js';

let db: TestDatabase;
let pool: pg.Pool;
let uow: UnitOfWork<Repositories>;
let wfA: string;
let wfB: string;

beforeAll(async () => {
  db = await createTestDatabase();
  pool = createPool(
    {
      connectionString: db.url,
      max: 4,
      applicationName: 'relay-api:test',
      statementTimeoutMs: 5_000,
      idleInTransactionTimeoutMs: 15_000,
    },
    { onIdleClientError: () => undefined },
  );
  uow = createUnitOfWork(createDb(pool), createRepositories);
  wfA = await insertWorkflow(db.pool);
  wfB = await insertWorkflow(db.pool);
});
afterAll(async () => {
  await pool.end();
  await db.drop();
});

function inTx<T>(fn: (r: Repositories) => Promise<T>): Promise<T> {
  return uow.transaction(async (r) => ({ ok: true, value: await fn(r) })).then((res) => res.value);
}

async function book(workflowId: string, costMicros: number | null, at: string, runId: string) {
  await db.pool.query(
    `INSERT INTO ai_cost_ledger (workspace_id, workflow_id, run_id, step_seq, attempt, call_no,
       node_id, model_requested, model_returned, prompt_tokens, completion_tokens, cost_micros,
       cost_source, created_at)
     VALUES ('ws_default', $1, $2, 1, 1, 1, 'ai', 'm', 'm', 1, 1, $3, $4, ${at})`,
    [workflowId, runId, costMicros, costMicros === null ? 'unpriced' : 'provider'],
  );
}

describe('ai budget repository', () => {
  it('REQ-417: sets, replaces and removes a budget and returns the limit each change replaced', async () => {
    const key = { scope: 'workflow' as const, workflowId: wfA };
    expect(await inTx((r) => r.aiBudgets.put(key, '5000000', 'usr_a'))).toBeNull();
    expect(await inTx((r) => r.aiBudgets.put(key, '7000000', 'usr_b'))).toBe('5000000');
    const listed = await inTx((r) => r.aiBudgets.list());
    expect(listed).toEqual([
      expect.objectContaining({ ...key, limitMicros: '7000000', updatedBy: 'usr_b' }),
    ]);
    expect(await inTx((r) => r.aiBudgets.remove(key))).toBe('7000000');
    expect(await inTx((r) => r.aiBudgets.remove(key))).toBeNull();
  });

  it("REQ-417: lists this month's spend for the workspace and each workflow budget, none for a run cap", async () => {
    await book(wfA, 1_500_000, 'now()', 'run_b1');
    await book(wfA, null, 'now()', 'run_b2');
    await book(wfB, 250_000, 'now()', 'run_b3');
    // Last month's spend doesn't count against this month's budget.
    await book(
      wfA,
      9_000_000,
      "(date_trunc('month', now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC') - interval '1 hour'",
      'run_b4',
    );
    await inTx(async (r) => {
      await r.aiBudgets.put({ scope: 'workspace', workflowId: '' }, '10000000', null);
      await r.aiBudgets.put({ scope: 'workflow', workflowId: wfA }, '5000000', null);
      await r.aiBudgets.put({ scope: 'run', workflowId: '' }, '100000', null);
      await r.aiBudgets.put({ scope: 'run', workflowId: wfA }, '50000', null);
    });
    const listed = await inTx((r) => r.aiBudgets.list());
    expect(listed.map((b) => [b.scope, b.workflowId, b.limitMicros, b.spentMicros])).toEqual([
      ['workspace', '', '10000000', '1750000'],
      ['workflow', wfA, '5000000', '1500000'],
      ['run', '', '100000', null],
      ['run', wfA, '50000', null],
    ]);
  });

  it('REQ-417: the month starts at midnight UTC on the first', async () => {
    const start = await inTx((r) => r.aiBudgets.monthStart());
    const now = new Date();
    expect(start.toISOString()).toBe(
      new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1)).toISOString(),
    );
  });

  it('REQ-417: knows only workflows in its own workspace', async () => {
    expect(await inTx((r) => r.aiBudgets.workflowExists(wfA))).toBe(true);
    expect(await inTx((r) => r.aiBudgets.workflowExists('wf_nowhere'))).toBe(false);
  });

  it('REQ-417: the table refuses a malformed budget', async () => {
    const insert = (scope: string, workflowId: string, limit: string) =>
      db.pool.query(
        `INSERT INTO ai_budgets (workspace_id, scope, workflow_id, limit_micros)
         VALUES ('ws_other', $1, $2, $3)`,
        [scope, workflowId, limit],
      );
    await expect(insert('workspace', 'wf_x', '1')).rejects.toThrow(/ai_budgets_scope_shape/);
    await expect(insert('workflow', '', '1')).rejects.toThrow(/ai_budgets_scope_shape/);
    await expect(insert('workspace', '', '-1')).rejects.toThrow(/check constraint/);
    await expect(insert('workspace', '', '1000000000000001')).rejects.toThrow(/check constraint/);
    await expect(insert('month', '', '1')).rejects.toThrow(/check constraint/);
  });

  it('REQ-417: the change lock makes a second change in the workspace wait for the first to commit', async () => {
    const order: string[] = [];
    let release: () => void = () => undefined;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    let locked: () => void = () => undefined;
    const first = new Promise<void>((resolve) => {
      locked = resolve;
    });
    const a = inTx(async (r) => {
      await r.aiBudgets.lock();
      locked();
      await held;
      order.push('a');
    });
    await first;
    const b = inTx(async (r) => {
      await r.aiBudgets.lock();
      order.push('b');
    });
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(order).toEqual([]);
    release();
    await Promise.all([a, b]);
    expect(order).toEqual(['a', 'b']);
  });
});
