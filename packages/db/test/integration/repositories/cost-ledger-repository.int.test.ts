import { LeaseLostError, type Lease } from '@relay/engine';
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  createDb,
  createPool,
  createRepositories,
  createUnitOfWork,
  type LedgerCall,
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
      max: 4,
      applicationName: 'relay-worker:test',
      statementTimeoutMs: 5_000,
      idleInTransactionTimeoutMs: 15_000,
    },
    { onIdleClientError: () => undefined },
  );
  uow = createUnitOfWork(createDb(pool), createRepositories);
  wf = await insertWorkflow(db.pool);
  // Two versions of one price and one that hasn't started yet: only the latest in force counts.
  await db.pool.query(
    `INSERT INTO ai_prices (model, effective_from, input_per_million_micros, output_per_million_micros, source)
     VALUES ('test-model', now() - interval '30 days', 1000000, 2000000, 'old'),
            ('test-model', now() - interval '1 day', 3000000, 7000000, 'current'),
            ('test-model', now() + interval '1 day', 9000000, 9000000, 'future'),
            ('asked-model', now() - interval '1 day', 5000000, 5000000, 'asked')`,
  );
});
afterAll(async () => {
  await pool.end();
  await db.drop();
});

async function claimedRun(): Promise<Lease> {
  await db.pool.query(
    `UPDATE jobs SET state = 'done', lease_owner = NULL, lease_expires_at = NULL`,
  );
  const runId = await insertQueuedRun(db.pool, { workflowId: wf });
  const c = await uow.transaction(async (r) => ({
    ok: true,
    c: await r.jobs.claimNext('w1', 30_000),
  }));
  if (c.c?.lease.runId !== runId) throw new Error('claimed the wrong run');
  return c.c.lease;
}

function call(over: Partial<LedgerCall> = {}): LedgerCall {
  return {
    stepSeq: 1,
    attempt: 1,
    callNo: 1,
    nodeId: 'classify',
    modelRequested: 'test-model',
    modelReturned: 'test-model',
    promptTokens: 1_000,
    completionTokens: 100,
    providerCostMicros: null,
    ...over,
  };
}

function record(lease: Lease, calls: readonly LedgerCall[]) {
  return uow.transaction(async (r) => {
    await r.jobs.fence(lease);
    return { ok: true, added: await r.costLedger.record(lease, calls) };
  });
}

interface Row {
  workspace_id: string;
  workflow_id: string;
  call_no: number;
  model_returned: string;
  cost_micros: string | null;
  cost_source: string;
  source: string | null;
}

async function rows(runId: string): Promise<Row[]> {
  const res = await db.pool.query<Row>(
    `SELECT l.workspace_id, l.workflow_id, l.call_no, l.model_returned, l.cost_micros,
            l.cost_source, p.source
     FROM ai_cost_ledger l LEFT JOIN ai_prices p ON p.id = l.price_id
     WHERE l.run_id = $1 ORDER BY l.step_seq, l.attempt, l.call_no`,
    [runId],
  );
  return res.rows;
}

describe('cost ledger repository', () => {
  it('REQ-281: prices a call from the latest price in force, rounded up, on the run workspace and workflow', async () => {
    const lease = await claimedRun();
    // 1,000 tokens at $3 a million and 101 at $7 a million: 3,000 + 707 micro-dollars.
    const res = await record(lease, [call({ promptTokens: 1_000, completionTokens: 101 })]);
    expect(res.added).toBe(1);
    expect(await rows(lease.runId)).toEqual([
      {
        workspace_id: 'ws_default',
        workflow_id: wf,
        call_no: 1,
        model_returned: 'test-model',
        cost_micros: '3707',
        cost_source: 'price_table',
        source: 'current',
      },
    ]);
  });

  it('REQ-422: a cache hit is booked with cache_hit true; every other call false', async () => {
    const lease = await claimedRun();
    await record(lease, [call({ callNo: 1, cacheHit: true }), call({ callNo: 2 })]);
    const res = await db.pool.query<{ call_no: number; cache_hit: boolean }>(
      'SELECT call_no, cache_hit FROM ai_cost_ledger WHERE run_id = $1 ORDER BY call_no',
      [lease.runId],
    );
    expect(res.rows).toEqual([
      { call_no: 1, cache_hit: true },
      { call_no: 2, cache_hit: false },
    ]);
  });

  it('REQ-281: rounds a fraction of a micro-dollar up, never down', async () => {
    const lease = await claimedRun();
    // One token at $0.50 a million is half a micro-dollar.
    await db.pool.query(
      `INSERT INTO ai_prices (model, effective_from, input_per_million_micros, output_per_million_micros, source)
       VALUES ('half-model', now() - interval '1 day', 500000, 0, 'half')`,
    );
    await record(lease, [
      call({
        modelRequested: 'half-model',
        modelReturned: 'half-model',
        promptTokens: 1,
        completionTokens: 0,
      }),
    ]);
    const [row] = await rows(lease.runId);
    expect(row?.cost_micros).toBe('1');
  });

  it("REQ-281: the provider's own cost wins over the price table, and an unknown model is unpriced", async () => {
    const lease = await claimedRun();
    await record(lease, [
      call({ callNo: 1, providerCostMicros: 12_345_678_901_234n }),
      call({ callNo: 2, modelRequested: 'nobody', modelReturned: 'nobody' }),
    ]);
    const got = await rows(lease.runId);
    expect(got.map((r) => [r.call_no, r.cost_micros, r.cost_source, r.source])).toEqual([
      [1, '12345678901234', 'provider', null],
      [2, null, 'unpriced', null],
    ]);
  });

  it('REQ-281: prices by the model that answered, falling back to the one asked for', async () => {
    const lease = await claimedRun();
    await record(lease, [
      call({ callNo: 1, modelRequested: 'asked-model', modelReturned: 'test-model' }),
      call({ callNo: 2, modelRequested: 'asked-model', modelReturned: 'asked-model-2026-01-01' }),
    ]);
    const got = await rows(lease.runId);
    expect(got.map((r) => [r.call_no, r.source])).toEqual([
      [1, 'current'],
      [2, 'asked'],
    ]);
  });

  it('REQ-281: a call already on the books is not counted twice', async () => {
    const lease = await claimedRun();
    expect((await record(lease, [call()])).added).toBe(1);
    expect((await record(lease, [call({ providerCostMicros: 1n })])).added).toBe(0);
    const got = await rows(lease.runId);
    expect(got.map((r) => r.cost_source)).toEqual(['price_table']);
  });

  it('REQ-281: a stale lease writes nothing and throws LeaseLostError', async () => {
    const lease = await claimedRun();
    const stale = { ...lease, leaseVersion: lease.leaseVersion + 1 };
    await expect(
      uow.transaction(async (r) => ({ ok: true, n: await r.costLedger.record(stale, [call()]) })),
    ).rejects.toBeInstanceOf(LeaseLostError);
    expect(await rows(lease.runId)).toEqual([]);
  });

  it('REQ-281: the seeded prices include the pinned model under both ids and the mock at zero', async () => {
    const res = await db.pool.query<{ model: string; i: string; o: string }>(
      `SELECT model, input_per_million_micros AS i, output_per_million_micros AS o FROM ai_prices
       WHERE model IN ('gpt-6-luna', 'openai/gpt-6-luna', 'alpha-small') ORDER BY model`,
    );
    expect(res.rows).toEqual([
      { model: 'alpha-small', i: '0', o: '0' },
      { model: 'gpt-6-luna', i: '100000', o: '500000' },
      { model: 'openai/gpt-6-luna', i: '100000', o: '500000' },
    ]);
  });

  it('REQ-281: ledger rows outlive their run', async () => {
    const lease = await claimedRun();
    await record(lease, [call()]);
    await db.pool.query(`DELETE FROM jobs WHERE run_id = $1`, [lease.runId]);
    await db.pool.query(`DELETE FROM runs WHERE id = $1`, [lease.runId]);
    expect(await rows(lease.runId)).toHaveLength(1);
  });
});
