import { DomainError } from '@relay/engine';
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  createAiInsightRepository,
  createDb,
  createPool,
  createUnitOfWork,
  DEFAULT_SCOPE,
  MAX_INSIGHT_WORKFLOWS,
  type AiInsightRepository,
  type UnitOfWork,
} from '@relay/db';
import { createTestDatabase, type TestDatabase } from '../../../../../test/harness/test-db.js';

// REQ-599, D-1741: the week's ledger the AI insights are computed from.
const FROM = '2026-11-23T00:00:00Z';
const TO = '2026-11-30T00:00:00Z';

let db: TestDatabase;
let pool: pg.Pool;
let uow: UnitOfWork<{ insights: AiInsightRepository }>;

/** One ledger call: workspace, workflow, run, call number, model, tokens, cost and time. */
async function call(
  ws: string,
  wf: string,
  run: string,
  callNo: number,
  model: string,
  tokens: readonly [number, number],
  cost: number | null,
  at: string,
): Promise<void> {
  await db.pool.query(
    `INSERT INTO ai_cost_ledger (workspace_id, workflow_id, run_id, step_seq, attempt, call_no,
       node_id, model_requested, model_returned, prompt_tokens, completion_tokens, cost_micros,
       cost_source, created_at)
     VALUES ($1, $2, $3, 1, 1, $4, 'n', $5, $5, $6, $7, $8, $9, $10)`,
    [
      ws,
      wf,
      run,
      callNo,
      model,
      tokens[0],
      tokens[1],
      cost,
      cost === null ? 'unpriced' : 'provider',
      at,
    ],
  );
}

beforeAll(async () => {
  db = await createTestDatabase();
  pool = createPool(
    {
      connectionString: db.url,
      max: 2,
      applicationName: 'relay-api',
      statementTimeoutMs: 5_000,
      idleInTransactionTimeoutMs: 15_000,
    },
    { onIdleClientError: () => undefined },
  );
  uow = createUnitOfWork(createDb(pool), (ex) => ({
    insights: createAiInsightRepository(ex, DEFAULT_SCOPE),
  }));
  await db.pool.query(
    `INSERT INTO workspaces (id, org_id, name) VALUES ('ws_other', 'org_default', 'Other')`,
  );
  await db.pool.query(
    `INSERT INTO ai_prices (model, effective_from, input_per_million_micros, output_per_million_micros, source)
     VALUES ('big', '2026-01-01T00:00:00Z', 5000000, 15000000, 'old'),
            ('big', '2026-11-01T00:00:00Z', 3000000, 15000000, 'in force'),
            ('big', '2026-11-30T00:00:00Z', 7, 7, 'from the end of the week'),
            ('big', '2026-12-05T00:00:00Z', 1, 1, 'after the week'),
            ('small', '2026-01-01T00:00:00Z', 150000, 600000, 'small'),
            ('unused', '2026-01-01T00:00:00Z', 1, 1, 'never answers')`,
  );
  const ws = DEFAULT_SCOPE.workspaceId;
  // wf_a: two runs this week, one with a repair call, on `big`; and one run the week before.
  await call(ws, 'wf_a', 'run_a1', 1, 'big', [1000, 200], 4_000_000, '2026-11-24T10:00:00Z');
  await call(ws, 'wf_a', 'run_a1', 2, 'big', [1200, 200], 3_000_000, '2026-11-24T10:00:01Z');
  await call(ws, 'wf_a', 'run_a2', 1, 'small', [800, 100], 500_000, '2026-11-29T23:59:59Z');
  await call(ws, 'wf_a', 'run_a0', 1, 'big', [1000, 200], 2_000_000, '2026-11-20T09:00:00Z');
  // wf_b: cheaper this week, plus an unpriced call that counts as nothing.
  await call(ws, 'wf_b', 'run_b1', 1, 'small', [500, 50], 1_000_000, FROM);
  await call(ws, 'wf_b', 'run_b2', 1, 'small', [500, 50], null, '2026-11-25T00:00:00Z');
  // Only the week before, only after the week, or another workspace: none is a row here.
  await call(ws, 'wf_old', 'run_o1', 1, 'unused', [1, 1], 9_000_000, '2026-11-16T00:00:00Z');
  await call(ws, 'wf_late', 'run_l1', 1, 'big', [1, 1], 9_000_000, TO);
  await call('ws_other', 'wf_x', 'run_x1', 1, 'big', [1, 1], 9_000_000, '2026-11-24T00:00:00Z');
});
/** One week's read in its own transaction, as the api reads it. */
async function read(from: string, to: string) {
  const out = await uow.transaction(async ({ insights }) => ({
    ok: true as const,
    week: await insights.week({ from, to }),
  }));
  return out.week;
}

afterAll(async () => {
  await pool.end();
  await db.drop();
});

describe('AI insight repository (REQ-599)', () => {
  it('REQ-599: reads the week and the week before by workflow, with repair spend, tokens and the top model', async () => {
    const week = await read(FROM, TO);
    expect(week.weekMicros).toBe('8500000');
    expect(week.priorMicros).toBe('11000000');
    expect(week.workflows).toEqual([
      {
        workflowId: 'wf_a',
        weekMicros: '7500000',
        priorMicros: '2000000',
        calls: 3,
        repairMicros: '3000000',
        topModel: 'big',
        topModelPromptTokens: 2200,
        topModelCompletionTokens: 400,
        topModelMicros: '7000000',
      },
      {
        workflowId: 'wf_b',
        weekMicros: '1000000',
        priorMicros: '0',
        calls: 2,
        repairMicros: '0',
        topModel: 'small',
        topModelPromptTokens: 1000,
        topModelCompletionTokens: 100,
        topModelMicros: '1000000',
      },
    ]);
    // The price in force on the week's last day, for models that answered in it.
    expect(week.prices).toEqual([
      { model: 'big', inputPerMillionMicros: '3000000', outputPerMillionMicros: '15000000' },
      { model: 'small', inputPerMillionMicros: '150000', outputPerMillionMicros: '600000' },
    ]);
  });

  it('REQ-599: an empty week answers zeros, and the read is bounded to the dearest workflows', async () => {
    const empty = await read('2025-01-06T00:00:00Z', '2025-01-13T00:00:00Z');
    expect(empty).toEqual({ weekMicros: '0', priorMicros: '0', workflows: [], prices: [] });
    await db.pool.query(
      `INSERT INTO ai_cost_ledger (workspace_id, workflow_id, run_id, step_seq, attempt, call_no,
         node_id, model_requested, model_returned, prompt_tokens, completion_tokens, cost_micros,
         cost_source, created_at)
       SELECT $1, 'wf_n' || lpad(n::text, 3, '0'), 'run_n' || n, 1, 1, 1, 'n', 'small', 'small',
              1, 1, n, 'provider', timestamptz '2025-02-04T00:00:00Z'
       FROM generate_series(1, 60) n`,
      [DEFAULT_SCOPE.workspaceId],
    );
    const many = await read('2025-02-03T00:00:00Z', '2025-02-10T00:00:00Z');
    expect(many.weekMicros).toBe(String((60 * 61) / 2));
    expect(many.workflows).toHaveLength(MAX_INSIGHT_WORKFLOWS);
    expect(many.workflows[0]?.workflowId).toBe('wf_n060');
  });

  it('REQ-599: refuses a window that is not 7 days between UTC midnights', async () => {
    for (const [from, to] of [
      ['2026-11-23T00:00:00Z', '2026-11-29T00:00:00Z'],
      ['2026-11-23T01:00:00Z', '2026-11-30T01:00:00Z'],
      ['2026-11-23', '2026-11-30'],
    ] as const) {
      await expect(read(from, to)).rejects.toThrow(DomainError);
    }
  });
});
