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
  /** The model asked for, when another one answered. */
  readonly requested?: string;
  /** An ai_prices row: the call is priced from the table. */
  readonly priceId?: string;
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
       cost_source, price_id, created_at)
     VALUES ($1, $2, $3, $4, 1, $5, 'ai', $10, $6, $7, 0, $8,
             CASE WHEN $8::bigint IS NULL THEN 'unpriced'
                  WHEN $11::bigint IS NULL THEN 'provider' ELSE 'price_table' END, $11, $9)`,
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
      c.requested ?? c.model ?? 'luna',
      c.priceId ?? null,
    ],
  );
}

let lunaPrice = '';

/** Rolls up every day of the window not rolled yet, a transaction each, as the sweep does. */
async function rollWindow(day: string): Promise<readonly string[]> {
  const days = await inTx((r) => r.spendAnomalies.unrolledDays(day));
  for (const d of days) await inTx((r) => r.spendAnomalies.rollUp(d));
  return days;
}

describe('dailyMetrics (REQ-598)', () => {
  beforeAll(async () => {
    const price = await db.pool.query<{ id: string }>(
      `INSERT INTO ai_prices (model, effective_from, input_per_million_micros,
         output_per_million_micros, source)
       VALUES ('luna', '2026-01-01T00:00:00Z', 1, 1, 'test') RETURNING id::text AS id`,
    );
    lunaPrice = price.rows[0]?.id ?? '';
    // A newer row for another model: a workflow's price id is its top model's, not the highest.
    const zeta = await db.pool.query<{ id: string }>(
      `INSERT INTO ai_prices (model, effective_from, input_per_million_micros,
         output_per_million_micros, source)
       VALUES ('zeta', '2026-01-01T00:00:00Z', 1, 1, 'test') RETURNING id::text AS id`,
    );
    const zetaPrice = zeta.rows[0]?.id ?? '';
    // The judged day: wf_a has two runs, one with a repair call that fell back to another model.
    await book({
      workflow: 'wf_a',
      run: 'run_a1',
      cost: 3_000_000,
      priceId: lunaPrice,
      at: `${DAY}T00:00:00Z`,
    });
    await book({ workflow: 'wf_a', run: 'run_a2', cost: 1_000_000, at: `${DAY}T10:00:00Z` });
    await book({
      workflow: 'wf_a',
      run: 'run_a2',
      callNo: 2,
      model: 'zeta',
      requested: 'luna',
      tokens: 50,
      cost: 500_000,
      priceId: zetaPrice,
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
    // The 29 days of the window, each rolled once; a second pass finds nothing left to roll.
    expect(await rollWindow(DAY)).toHaveLength(29);
    expect(await rollWindow(DAY)).toEqual([]);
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
        fallbackCalls: 0,
        newestPriceId: null,
        topModel: 'luna',
      },
      {
        day: DAY,
        costMicros: '4500000',
        runs: 2,
        calls: 3,
        tokens: 250,
        laterCalls: 1,
        fallbackCalls: 1,
        newestPriceId: Number(lunaPrice),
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

  it('REQ-598: counts fallback calls under the model that answered them', async () => {
    const out = await inTx((r) =>
      r.spendAnomalies.dailyMetrics({ day: DAY, floorMicros: 1n, maxSubjects: 10 }),
    );
    expect(out.find((s) => s.subject === 'zeta')?.days).toEqual([
      expect.objectContaining({ runs: 1, calls: 1, laterCalls: 1, fallbackCalls: 1 }),
    ]);
  });

  it("REQ-598: gives a workflow its top model's newest price id, and each model its own", async () => {
    const out = await inTx((r) =>
      r.spendAnomalies.dailyMetrics({ day: DAY, floorMicros: 1n, maxSubjects: 10 }),
    );
    const last = (subject: string) => out.find((s) => s.subject === subject)?.days.at(-1);
    expect(last('wf_a')).toMatchObject({ topModel: 'luna', newestPriceId: Number(lunaPrice) });
    expect(last('luna')?.newestPriceId).toBe(Number(lunaPrice));
    expect(last('zeta')?.newestPriceId).toBeGreaterThan(Number(lunaPrice));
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

describe('rollups and judged days (REQ-598)', () => {
  it('REQ-598: rolling a day up twice adds nothing, and old rollups past the window go', async () => {
    const count = async (day: string) =>
      Number(
        (
          await db.pool.query<{ n: string }>(
            `SELECT count(*)::text AS n FROM ai_spend_daily WHERE day = $1`,
            [day],
          )
        ).rows[0]?.n,
      );
    const before = await count(DAY);
    await inTx((r) => r.spendAnomalies.rollUp(DAY));
    expect(await count(DAY)).toBe(before);
    // 36 days on, DAY falls out of the kept window when a later day is rolled up.
    await inTx((r) => r.spendAnomalies.rollUp('2027-01-12'));
    expect(await count(DAY)).toBe(0);
  });

  it('REQ-598: marks a day judged once, so later hourly passes skip the read', async () => {
    const day = '2026-12-05';
    await inTx((r) => r.spendAnomalies.rollUp(day));
    expect(await inTx((r) => r.spendAnomalies.judged(day))).toBe(false);
    expect(await inTx((r) => r.spendAnomalies.markJudged(day, 2))).toBe(true);
    // A second api that judged the same day at the same time adds nothing.
    expect(await inTx((r) => r.spendAnomalies.markJudged(day, 2))).toBe(false);
    expect(await inTx((r) => r.spendAnomalies.judged(day))).toBe(true);
    expect(await inTx((r) => r.spendAnomalies.judged('2026-12-04'))).toBe(false);
  });
});
