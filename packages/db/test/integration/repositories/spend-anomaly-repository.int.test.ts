import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  createDb,
  createPool,
  createRepositories,
  createUnitOfWork,
  type NewSpendAnomaly,
  type Repositories,
  type UnitOfWork,
} from '@relay/db';
import { createTestDatabase, type TestDatabase } from '../../../../../test/harness/test-db.js';

// REQ-598, D-1611: the anomaly sweep's ledger read and the flags it keeps.

let db: TestDatabase;
let pool: pg.Pool;
let uow: UnitOfWork<Repositories>;

const DAY = '2026-12-07';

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
});
afterAll(async () => {
  await pool.end();
  await db.drop();
});

function inTx<T>(fn: (r: Repositories) => Promise<T>): Promise<T> {
  return uow.transaction(async (r) => ({ ok: true, value: await fn(r) })).then((res) => res.value);
}

interface Call {
  readonly ws?: string;
  readonly workflow: string;
  readonly run: string;
  readonly callNo?: number;
  readonly model?: string;
  readonly tokens?: number;
  readonly cost: number | null;
  readonly at: string;
}

let seq = 0;
async function book(c: Call): Promise<void> {
  seq += 1;
  await db.pool.query(
    `INSERT INTO ai_cost_ledger (workspace_id, workflow_id, run_id, step_seq, attempt, call_no,
       node_id, model_requested, model_returned, prompt_tokens, completion_tokens, cost_micros,
       cost_source, created_at)
     VALUES ($1, $2, $3, $4, 1, $5, 'ai', $6, $6, $7, 0, $8,
             CASE WHEN $8::bigint IS NULL THEN 'unpriced' ELSE 'provider' END, $9)`,
    [
      c.ws ?? 'ws_default',
      c.workflow,
      c.run,
      seq,
      c.callNo ?? 1,
      c.model ?? 'luna',
      c.tokens ?? 100,
      c.cost,
      c.at,
    ],
  );
}

describe('dailyMetrics (REQ-598)', () => {
  beforeAll(async () => {
    // The judged day: wf_a has two runs, one with a repair call on another model.
    await book({ workflow: 'wf_a', run: 'run_a1', cost: 3_000_000, at: `${DAY}T00:00:00Z` });
    await book({ workflow: 'wf_a', run: 'run_a2', cost: 1_000_000, at: `${DAY}T10:00:00Z` });
    await book({
      workflow: 'wf_a',
      run: 'run_a2',
      callNo: 2,
      model: 'zeta',
      tokens: 50,
      cost: 500_000,
      at: `${DAY}T23:59:59.999Z`,
    });
    // History: 28 days back is read, 29 is not; the next day is not.
    await book({ workflow: 'wf_a', run: 'run_old', cost: 7, at: '2026-11-09T12:00:00Z' });
    await book({ workflow: 'wf_a', run: 'run_far', cost: 9, at: '2026-11-08T23:59:59Z' });
    await book({ workflow: 'wf_a', run: 'run_next', cost: 9, at: '2026-12-08T00:00:00Z' });
    // Under the floor on the day, so never read, though it spent plenty before.
    await book({
      workflow: 'wf_cheap',
      run: 'run_c1',
      model: 'tiny',
      cost: 10,
      at: `${DAY}T05:00:00Z`,
    });
    await book({
      workflow: 'wf_cheap',
      run: 'run_c0',
      model: 'tiny',
      cost: 99_000_000,
      at: '2026-12-01T05:00:00Z',
    });
    // Unpriced calls count as nothing; another workspace's never counts.
    await book({
      workflow: 'wf_b',
      run: 'run_b1',
      model: 'mid',
      cost: null,
      at: `${DAY}T05:00:00Z`,
    });
    await book({
      workflow: 'wf_b',
      run: 'run_b2',
      model: 'mid',
      cost: 2_000_000,
      at: `${DAY}T06:00:00Z`,
    });
    await book({
      ws: 'ws_other',
      workflow: 'wf_a',
      run: 'run_x',
      cost: 50_000_000,
      at: `${DAY}T05:00:00Z`,
    });
  });

  it("REQ-598: reads each candidate subject's UTC days in the 28 days up to the judged day", async () => {
    const out = await inTx((r) =>
      r.spendAnomalies.dailyMetrics({ day: DAY, floorMicros: 1_000_000n, maxSubjects: 10 }),
    );
    expect(out.map((s) => [s.kind, s.subject])).toEqual([
      ['model', 'luna'],
      ['model', 'mid'],
      ['workflow', 'wf_a'],
      ['workflow', 'wf_b'],
    ]);
    const wfA = out.find((s) => s.subject === 'wf_a');
    expect(wfA?.days).toEqual([
      {
        day: '2026-11-09',
        costMicros: '7',
        runs: 1,
        calls: 1,
        tokens: 100,
        laterCalls: 0,
        topModel: 'luna',
      },
      {
        day: DAY,
        costMicros: '4500000',
        runs: 2,
        calls: 3,
        tokens: 250,
        laterCalls: 1,
        topModel: 'luna',
      },
    ]);
    // The model split counts only its own calls: zeta's repair call isn't luna's.
    expect(out.find((s) => s.subject === 'luna')?.days.at(-1)).toMatchObject({
      costMicros: '4000000',
      runs: 2,
      calls: 2,
      laterCalls: 0,
    });
    // An unpriced call counts as a run and a call that cost nothing.
    expect(out.find((s) => s.subject === 'wf_b')?.days).toEqual([
      expect.objectContaining({ costMicros: '2000000', runs: 2, calls: 2 }),
    ]);
  });

  it('REQ-598: keeps only the dearest subjects when asked for fewer', async () => {
    const out = await inTx((r) =>
      r.spendAnomalies.dailyMetrics({ day: DAY, floorMicros: 1_000_000n, maxSubjects: 1 }),
    );
    expect(out.map((s) => s.subject)).toEqual(['wf_a']);
  });

  it('REQ-598: refuses a malformed day', async () => {
    await expect(
      inTx((r) =>
        r.spendAnomalies.dailyMetrics({ day: '2026-13-40', floorMicros: 1n, maxSubjects: 1 }),
      ),
    ).rejects.toMatchObject({ code: 'invalid_argument' });
  });
});

describe('record, list and acknowledge (REQ-598)', () => {
  const flag = (id: string, subject: string, day: string): NewSpendAnomaly => ({
    id: `san_${id.repeat(32)}`,
    kind: 'workflow',
    subject,
    day,
    metric: 'daily_spend',
    valueMicros: 60_000_000n,
    medianMicros: 20_000_000n,
    score: 26.98,
    driver: 'more_runs',
    factors: { runs: 3, cost_per_token: 1 },
  });

  it('REQ-598: records a flag once: a second sweep of the same day inserts nothing', async () => {
    const first = await inTx((r) =>
      r.spendAnomalies.record([flag('1', 'wf_a', '2026-12-06'), flag('2', 'wf_b', '2026-12-07')]),
    );
    expect(first.map((a) => [a.id, a.subject, a.score, a.valueMicros])).toEqual([
      [`san_${'1'.repeat(32)}`, 'wf_a', 26.98, '60000000'],
      [`san_${'2'.repeat(32)}`, 'wf_b', 26.98, '60000000'],
    ]);
    expect(first[0]?.seq).toMatch(/^\d+$/);
    // Same subjects, days and metric under new ids: the unique key holds.
    const again = await inTx((r) =>
      r.spendAnomalies.record([flag('3', 'wf_a', '2026-12-06'), flag('4', 'wf_b', '2026-12-07')]),
    );
    expect(again).toEqual([]);
  });

  it('REQ-598: lists open flags first, then the newest day', async () => {
    const before = await inTx((r) => r.spendAnomalies.list(10));
    expect(before.map((a) => a.subject)).toEqual(['wf_b', 'wf_a']);
    const out = await inTx((r) => r.spendAnomalies.acknowledge(`san_${'2'.repeat(32)}`, 'usr_1'));
    expect(out).toMatchObject({ kind: 'acknowledged', anomaly: { acknowledgedBy: 'usr_1' } });
    const after = await inTx((r) => r.spendAnomalies.list(10));
    expect(after.map((a) => a.subject)).toEqual(['wf_a', 'wf_b']);
    expect(after[0]?.factors).toEqual({ runs: 3, cost_per_token: 1 });
  });

  it('REQ-598: acknowledges once and reports a repeat or an unknown id', async () => {
    const id = `san_${'1'.repeat(32)}`;
    const first = await inTx((r) => r.spendAnomalies.acknowledge(id, 'usr_1'));
    expect(first.kind).toBe('acknowledged');
    const again = await inTx((r) => r.spendAnomalies.acknowledge(id, 'usr_2'));
    expect(again).toMatchObject({ kind: 'already', anomaly: { acknowledgedBy: 'usr_1' } });
    const missing = await inTx((r) => r.spendAnomalies.acknowledge(`san_${'9'.repeat(32)}`, 'u'));
    expect(missing).toEqual({ kind: 'not_found' });
  });
});
