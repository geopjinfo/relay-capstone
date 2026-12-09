import { randomBytes } from 'node:crypto';
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  createDb,
  createPool,
  createSimulationSpendRepository,
  createUnitOfWork,
  type SimulationCall,
  type SimulationSpendRepository,
} from '@relay/db';
import { createTestDatabase, type TestDatabase } from '../../../../../test/harness/test-db.js';

// REQ-338 part two, D-1937: a live simulation's calls booked by the api, run as the api's own
// role so the grants and policies of 0128 and 0129 are what's tested.
let db: TestDatabase;
let apiPool: pg.Pool;
const LOGIN = `relay_api_login_${randomBytes(4).toString('hex')}`;
const PASSWORD = randomBytes(12).toString('hex');
let n = 0;

function tx<T>(ws: string, fn: (r: SimulationSpendRepository) => Promise<T>): Promise<T> {
  return createUnitOfWork(
    createDb(apiPool),
    (ex) => ({ spend: createSimulationSpendRepository(ex, { workspaceId: ws }) }),
    { workspaceId: ws },
  )
    .transaction(async ({ spend }) => ({ ok: true as const, value: await fn(spend) }))
    .then((res) => res.value);
}

function workspace(): string {
  n += 1;
  return `ws_sim_${String(n)}`;
}

// The ledger's key is global, as run ids are: each test books under simulation ids of its own.
const sim = (digit: string): string => `run_sim_${digit.repeat(32)}`;
const call = (over: Partial<SimulationCall> = {}): SimulationCall => ({
  workflowId: 'wf_sim',
  simulationId: sim('a'),
  callNo: 1,
  nodeId: 'ask',
  route: 'fast',
  modelReturned: 'sim-model',
  promptTokens: 300,
  completionTokens: 200,
  ...over,
});

async function budget(ws: string, scope: string, workflowId: string, limit: number) {
  await db.pool.query(
    `INSERT INTO ai_budgets (workspace_id, scope, workflow_id, limit_micros) VALUES ($1, $2, $3, $4)`,
    [ws, scope, workflowId, limit],
  );
}

async function rows(ws: string) {
  const res = await db.pool.query<{
    run_id: string;
    step_seq: number;
    origin: string;
    cost_micros: string | null;
    cost_source: string;
    model_requested: string;
  }>(
    `SELECT run_id, step_seq, origin, cost_micros::text, cost_source, model_requested
     FROM ai_cost_ledger WHERE workspace_id = $1 ORDER BY run_id, step_seq`,
    [ws],
  );
  return res.rows;
}

beforeAll(async () => {
  db = await createTestDatabase();
  await db.pool.query(`CREATE ROLE ${LOGIN} LOGIN PASSWORD '${PASSWORD}' IN ROLE relay_api`);
  const url = new URL(db.url);
  url.username = LOGIN;
  url.password = PASSWORD;
  apiPool = createPool(
    {
      connectionString: url.toString(),
      max: 4,
      applicationName: 'relay-api:test',
      statementTimeoutMs: 5_000,
      idleInTransactionTimeoutMs: 15_000,
    },
    { onIdleClientError: () => undefined },
  );
  // $1 a million tokens either way: a call's cost in micro-dollars is its token count.
  await db.pool.query(
    `INSERT INTO ai_prices (model, effective_from, input_per_million_micros, output_per_million_micros, source)
     VALUES ('sim-model', now() - interval '1 day', 1000000, 1000000, 'test')`,
  );
});
afterAll(async () => {
  await apiPool.end();
  await db.drop();
});

describe('simulation spend repository (REQ-338 part two)', () => {
  it('REQ-338: the api books a live call as a simulation row priced from ai_prices, once', async () => {
    const ws = workspace();
    expect(await tx(ws, (r) => r.book(call()))).toBe(true);
    expect(await tx(ws, (r) => r.book(call()))).toBe(false);
    expect(await tx(ws, (r) => r.book(call({ callNo: 2, modelReturned: 'no-price' })))).toBe(true);
    expect(await rows(ws)).toEqual([
      {
        run_id: sim('a'),
        step_seq: 1,
        origin: 'simulation',
        cost_micros: '500',
        cost_source: 'price_table',
        model_requested: 'fast',
      },
      {
        run_id: sim('a'),
        step_seq: 2,
        origin: 'simulation',
        cost_micros: null,
        cost_source: 'unpriced',
        model_requested: 'fast',
      },
    ]);
  });

  it('REQ-338: the api can insert only simulation rows under a simulation id, only in its own workspace, and never update or delete', async () => {
    const ws = workspace();
    const client = await apiPool.connect();
    try {
      await client.query('BEGIN');
      await client.query(`SELECT set_config('relay.workspace_id', $1, true)`, [ws]);
      await client.query('SAVEPOINT a');
      await expect(
        client.query(
          `INSERT INTO ai_cost_ledger (workspace_id, workflow_id, run_id, step_seq, attempt, call_no,
             node_id, model_requested, model_returned, prompt_tokens, completion_tokens, cost_source)
           VALUES ($1, 'wf', 'run_x', 1, 1, 1, 'n', 'm', 'm', 1, 1, 'unpriced')`,
          [ws],
        ),
      ).rejects.toThrow(/row-level security/);
      await client.query('ROLLBACK TO SAVEPOINT a');
      await expect(
        client.query(
          `INSERT INTO ai_cost_ledger (workspace_id, workflow_id, run_id, step_seq, attempt, call_no,
             node_id, model_requested, model_returned, prompt_tokens, completion_tokens, cost_source,
             origin)
           VALUES ('ws_other', 'wf', $1, 1, 1, 1, 'n', 'm', 'm', 1, 1, 'unpriced',
             'simulation')`,
          [sim('5')],
        ),
      ).rejects.toThrow(/row-level security/);
      await client.query('ROLLBACK TO SAVEPOINT a');
      // A simulation row on a real run's id would count against its cap and push the run's own
      // booking out through ON CONFLICT DO NOTHING.
      await expect(
        client.query(
          `INSERT INTO ai_cost_ledger (workspace_id, workflow_id, run_id, step_seq, attempt, call_no,
             node_id, model_requested, model_returned, prompt_tokens, completion_tokens, cost_source,
             origin)
           VALUES ($1, 'wf', 'run_01J9REAL', 1, 1, 1, 'n', 'm', 'm', 1, 1, 'unpriced', 'simulation')`,
          [ws],
        ),
      ).rejects.toThrow(/row-level security/);
      await client.query('ROLLBACK TO SAVEPOINT a');
      await expect(
        client.query(`UPDATE ai_cost_ledger SET cost_micros = 0 WHERE workspace_id = $1`, [ws]),
      ).rejects.toThrow(/permission denied/);
      await client.query('ROLLBACK TO SAVEPOINT a');
      await expect(
        client.query(`DELETE FROM ai_cost_ledger WHERE workspace_id = $1`, [ws]),
      ).rejects.toThrow(/permission denied/);
      await client.query('ROLLBACK');
    } finally {
      client.release();
    }
    await expect(tx(ws, (r) => r.book(call({ simulationId: 'run_real_1' })))).rejects.toThrow(
      /bad simulation id/,
    );
  });

  it('REQ-338: no writer can put a run row under a simulation id or a simulation row under a run id', async () => {
    const insert = (runId: string, origin: string) =>
      db.pool.query(
        `INSERT INTO ai_cost_ledger (workspace_id, workflow_id, run_id, step_seq, attempt, call_no,
           node_id, model_requested, model_returned, prompt_tokens, completion_tokens, cost_source,
           origin)
         VALUES ('ws_owner', 'wf', $1, 1, 1, 1, 'n', 'm', 'm', 1, 1, 'unpriced', $2)`,
        [runId, origin],
      );
    await expect(insert(sim('6'), 'run')).rejects.toThrow(/ai_cost_ledger_origin_run_id/);
    await expect(insert('run_01J9REAL', 'simulation')).rejects.toThrow(
      /ai_cost_ledger_origin_run_id/,
    );
    await expect(insert(sim('6'), 'test')).rejects.toThrow(/ai_cost_ledger_origin_check/);
  });

  it('REQ-338: a full workspace, workflow or run-cap budget is named, widest first, counting live holds', async () => {
    const ws = workspace();
    expect(await tx(ws, (r) => r.fullBudget('wf_sim', sim('1')))).toBeNull();

    await budget(ws, 'workspace', '', 2000);
    await budget(ws, 'workflow', 'wf_sim', 1000);
    await budget(ws, 'run', '', 600);
    await tx(ws, (r) => r.book(call({ simulationId: sim('1') })));
    // 500 booked: every budget has room.
    expect(await tx(ws, (r) => r.fullBudget('wf_sim', sim('1')))).toBeNull();
    await tx(ws, (r) =>
      r.book(call({ simulationId: sim('1'), callNo: 2, promptTokens: 50, completionTokens: 50 })),
    );
    // 600 booked on this simulation fills its run cap; another simulation still has room.
    expect(await tx(ws, (r) => r.fullBudget('wf_sim', sim('1')))).toEqual({
      scope: 'run',
      workflowId: '',
      limitMicros: '600',
      spentMicros: '600',
      heldMicros: '0',
    });
    expect(await tx(ws, (r) => r.fullBudget('wf_sim', sim('2')))).toBeNull();

    // A running step's live hold takes the workflow's last 400; an expired hold counts nothing.
    await db.pool.query(
      `INSERT INTO ai_budget_holds (run_id, step_seq, attempt, workspace_id, workflow_id, hold_micros, expires_at)
       VALUES ('run_live', 1, 1, $1, 'wf_sim', 400, now() + interval '1 minute'),
              ('run_dead', 1, 1, $1, 'wf_sim', 5000, now() - interval '1 second')`,
      [ws],
    );
    expect(await tx(ws, (r) => r.fullBudget('wf_sim', sim('2')))).toEqual({
      scope: 'workflow',
      workflowId: 'wf_sim',
      limitMicros: '1000',
      spentMicros: '600',
      heldMicros: '400',
    });
    // Another workflow is held only by the workspace budget, which has 1000 left.
    expect(await tx(ws, (r) => r.fullBudget('wf_other', sim('3')))).toBeNull();
    await db.pool.query(
      `UPDATE ai_budgets SET limit_micros = 1000 WHERE workspace_id = $1 AND scope = 'workspace'`,
      [ws],
    );
    expect(await tx(ws, (r) => r.fullBudget('wf_other', sim('3')))).toMatchObject({
      scope: 'workspace',
      spentMicros: '600',
      heldMicros: '400',
    });
  });

  it("REQ-338: with both run caps full, the workflow's own cap is named, as the worker names it", async () => {
    const ws = workspace();
    await budget(ws, 'run', '', 100);
    await budget(ws, 'run', 'wf_sim', 100);
    await tx(ws, (r) => r.book(call({ simulationId: sim('7') })));
    expect(await tx(ws, (r) => r.fullBudget('wf_sim', sim('7')))).toMatchObject({
      scope: 'run',
      workflowId: 'wf_sim',
    });
  });

  it("REQ-338: another workspace's spend and holds never fill this one's budgets", async () => {
    const a = workspace();
    const b = workspace();
    await budget(a, 'workspace', '', 100);
    await tx(b, (r) => r.book(call({ simulationId: sim('4') })));
    await db.pool.query(
      `INSERT INTO ai_budget_holds (run_id, step_seq, attempt, workspace_id, workflow_id, hold_micros, expires_at)
       VALUES ('run_b', 1, 1, $1, 'wf_sim', 900, now() + interval '1 minute')`,
      [b],
    );
    expect(await tx(a, (r) => r.fullBudget('wf_sim', sim('1')))).toBeNull();
  });
});
