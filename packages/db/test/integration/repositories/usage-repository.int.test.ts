import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  createDb,
  createOperatorUsageRepository,
  createUsageRepository,
  type UsageRepository,
} from '@relay/db';
import { insertWorkflow, newRunId } from '../../../../../test/harness/builders.js';
import { createTestDatabase, type TestDatabase } from '../../../../../test/harness/test-db.js';

const DAY = '2026-11-02';
let db: TestDatabase;
let usage: UsageRepository;

/** A finished run of the workspace created at `at`, with `steps` steps started then too. */
async function run(workspaceId: string, at: string, steps: number): Promise<string> {
  const wf = await insertWorkflow(db.pool, { workspaceId });
  const id = newRunId();
  await db.pool.query(
    `INSERT INTO runs (id, workflow_id, definition_snapshot, status, trigger_type, input, trace_id,
                       workspace_id, created_at, finished_at)
     SELECT $1, w.id, w.definition, 'succeeded', 'manual', '{}', $2, $3, $4, $4
       FROM workflows w WHERE w.id = $5`,
    [id, randomBytes(16).toString('hex'), workspaceId, at, wf],
  );
  for (let seq = 1; seq <= steps; seq += 1)
    await db.pool.query(
      `INSERT INTO steps (run_id, step_seq, node_id, node_type, status, workspace_id, started_at)
       VALUES ($1, $2, $5, 'transform', 'succeeded', $3, $4)`,
      [id, seq, workspaceId, at, `n${String(seq)}`],
    );
  return id;
}

async function spend(workspaceId: string, at: string, micros: number | null): Promise<void> {
  await db.pool.query(
    `INSERT INTO ai_cost_ledger (workspace_id, workflow_id, run_id, step_seq, attempt, call_no,
       node_id, model_requested, model_returned, prompt_tokens, completion_tokens, cost_micros,
       cost_source, created_at)
     VALUES ($1, 'wf_x', $2, 1, 1, 1, 'n1', 'm', 'm', 1, 1, $3, $4, $5)`,
    [workspaceId, newRunId(), micros, micros === null ? 'unpriced' : 'provider', at],
  );
}

async function stored(): Promise<Record<string, number | boolean>> {
  const res = await db.pool.query<{
    org_id: string;
    meter: string;
    value: string;
    closed: boolean;
  }>(`SELECT org_id, meter, value, closed FROM org_usage_daily WHERE day = $1`, [DAY]);
  const out: Record<string, number | boolean> = {};
  for (const r of res.rows) {
    out[`${r.org_id}:${r.meter}`] = Number(r.value);
    out[`${r.org_id}:${r.meter}:closed`] = r.closed;
  }
  return out;
}

beforeAll(async () => {
  db = await createTestDatabase();
  usage = createUsageRepository(createDb(db.pool));
  await db.pool.query(`INSERT INTO organizations (id, name) VALUES ('org_b', 'B');
    INSERT INTO workspaces (id, org_id, name) VALUES ('ws_b1', 'org_b', 'B1'), ('ws_b2', 'org_b', 'B2')`);
  await run('ws_default', `${DAY}T10:00:00Z`, 2);
  await run('ws_b1', `${DAY}T00:00:00Z`, 1);
  await run('ws_b2', `${DAY}T23:59:59Z`, 3);
  // Outside the day on both sides: never counted.
  await run('ws_b1', '2026-11-01T23:59:59Z', 5);
  await run('ws_b1', '2026-11-03T00:00:00Z', 5);
  await spend('ws_b1', `${DAY}T12:00:00Z`, 1500);
  await spend('ws_b2', `${DAY}T13:00:00Z`, 500);
  await spend('ws_b2', `${DAY}T14:00:00Z`, null);
  // A live simulation's model call is real spend (D-1937).
  await db.pool.query(
    `INSERT INTO ai_cost_ledger (workspace_id, workflow_id, run_id, step_seq, attempt, call_no,
       node_id, model_requested, model_returned, prompt_tokens, completion_tokens, cost_micros,
       cost_source, created_at, origin)
     VALUES ('ws_b1', 'wf_x', $1, 1, 1, 1, 'n1', 'm', 'm', 1, 1, 100, 'provider', $2, 'simulation')`,
    [`run_sim_${randomBytes(16).toString('hex')}`, `${DAY}T16:00:00Z`],
  );
  // A recovered run's carried prefix keeps the source's start time but ran only once.
  const source = await run('ws_b1', `${DAY}T08:00:00Z`, 0);
  const recovered = await run('ws_b1', `${DAY}T20:00:00Z`, 0);
  await db.pool.query(
    `INSERT INTO steps (run_id, step_seq, node_id, node_type, status, workspace_id, started_at,
                        carried_from_run_id, carried_from_step_seq)
     VALUES ($1, 1, 'n1', 'transform', 'succeeded', 'ws_b1', $2, $3, 1)`,
    [recovered, `${DAY}T08:00:00Z`, source],
  );
});
afterAll(async () => db.drop());

describe('usage metering (REQ-751)', () => {
  it('REQ-751: the rollup counts runs, steps and AI spend per org from source rows, across its workspaces', async () => {
    expect(await usage.rollupDay(DAY)).toBe(5);
    expect(await stored()).toMatchObject({
      'org_default:runs': 1,
      'org_default:steps': 2,
      // Two plus the recovery's source and the recovered run.
      'org_b:runs': 4,
      // The carried step is not counted again.
      'org_b:steps': 4,
      // Simulation spend included, the unpriced call as zero.
      'org_b:ai_spend_micros': 2100,
      // The day ended long ago, so its rows are final.
      'org_b:runs:closed': true,
    });
    expect(await usage.recountDay(DAY)).toEqual([]);
  });

  it('REQ-751: a closed day is never changed, and the recount check reports usage the rollup missed', async () => {
    await spend('ws_b1', `${DAY}T15:00:00Z`, 250);
    await usage.rollupDay(DAY);
    expect((await stored())['org_b:ai_spend_micros']).toBe(2100);
    expect(await usage.recountDay(DAY)).toEqual([
      { orgId: 'org_b', meter: 'ai_spend_micros', stored: 2100, recounted: 2350 },
    ]);
    // An org with no row yet doesn't get one on a closed day either.
    await db.pool.query(`INSERT INTO organizations (id, name) VALUES ('org_late', 'Late');
      INSERT INTO workspaces (id, org_id, name) VALUES ('ws_late', 'org_late', 'Late')`);
    await spend('ws_late', `${DAY}T18:00:00Z`, 50);
    expect(await usage.rollupDay(DAY)).toBe(0);
    expect(Object.keys(await stored()).some((k) => k.startsWith('org_late'))).toBe(false);
  });

  it('REQ-751: retention deleting counted runs never lowers usage; the check shows it as stored above recounted', async () => {
    await db.pool.query(`DELETE FROM runs WHERE workspace_id = 'ws_default'`);
    await usage.rollupDay(DAY);
    expect(await stored()).toMatchObject({ 'org_default:runs': 1, 'org_default:steps': 2 });
    const drift = await usage.recountDay(DAY);
    expect(drift).toContainEqual({ orgId: 'org_default', meter: 'runs', stored: 1, recounted: 0 });
  });

  it('REQ-751: rows counted while a day was open close once it has ended an hour ago', async () => {
    const past = '2026-11-20';
    await run('ws_b1', `${past}T09:00:00Z`, 0);
    await db.pool.query(
      `INSERT INTO org_usage_daily (org_id, day, meter, value, closed)
       VALUES ('org_b', $1, 'runs', 1, false), ('org_b', $1, 'steps', 3, false)`,
      [past],
    );
    await usage.rollupDay(past);
    const res = await db.pool.query<{ meter: string; value: string; closed: boolean }>(
      `SELECT meter, value, closed FROM org_usage_daily
        WHERE org_id = 'org_b' AND day = $1 ORDER BY meter`,
      [past],
    );
    // The steps row has no source rows left to count; it keeps its value and still closes.
    expect(res.rows).toEqual([
      { meter: 'runs', value: '1', closed: true },
      { meter: 'steps', value: '3', closed: true },
    ]);
  });

  it("REQ-751: today's rows stay open and grow as more usage lands", async () => {
    // Clear of midnight, so both runs land on the same UTC day.
    const clock = new Date();
    if (clock.getUTCHours() === 23 && clock.getUTCMinutes() === 59)
      await new Promise((r) => setTimeout(r, 61_000));
    const today = new Date().toISOString().slice(0, 10);
    await run('ws_b1', new Date().toISOString(), 0);
    await usage.rollupDay(today);
    await run('ws_b1', new Date().toISOString(), 0);
    await usage.rollupDay(today);
    const res = await db.pool.query<{ value: string; closed: boolean }>(
      `SELECT value, closed FROM org_usage_daily WHERE org_id = 'org_b' AND day = $1 AND meter = 'runs'`,
      [today],
    );
    expect(res.rows).toEqual([{ value: '2', closed: false }]);
  });

  it('REQ-751: the api role reads only its own org counters and writes them only through the rollup', async () => {
    const client = await db.pool.connect();
    try {
      await client.query('BEGIN');
      await client.query('SET LOCAL ROLE relay_api');
      await client.query("SELECT set_config('relay.workspace_id', 'ws_b2', true)");
      const orgs = await client.query<{ org_id: string }>(
        'SELECT DISTINCT org_id FROM org_usage_daily',
      );
      expect(orgs.rows).toEqual([{ org_id: 'org_b' }]);
      await client.query('SAVEPOINT w');
      await expect(
        client.query(`UPDATE org_usage_daily SET value = 0 WHERE org_id = 'org_b'`),
      ).rejects.toMatchObject({ code: '42501' });
      await client.query('ROLLBACK TO SAVEPOINT w');
      expect((await client.query('SELECT relay_usage_rollup($1::date)', [DAY])).rowCount).toBe(1);
      await expect(
        client.query('SELECT * FROM relay_usage_count($1::date)', [DAY]),
      ).rejects.toMatchObject({ code: '42501' });
      await client.query('ROLLBACK');
      await client.query('BEGIN');
      await client.query('SET LOCAL ROLE relay_worker');
      await client.query('SAVEPOINT r');
      await expect(
        client.query('SELECT relay_usage_rollup($1::date)', [DAY]),
      ).rejects.toMatchObject({ code: '42501' });
      await client.query('ROLLBACK TO SAVEPOINT r');
      await expect(
        client.query('SELECT * FROM relay_usage_recount($1::date)', [DAY]),
      ).rejects.toMatchObject({ code: '42501' });
    } finally {
      await client.query('ROLLBACK');
      client.release();
    }
  });

  it('REQ-751: a malformed day is refused before it reaches the database', async () => {
    await expect(usage.rollupDay('2026-13-40')).rejects.toThrow();
  });
  it("REQ-754: spend on the operator's key is its own meter, a part of AI spend, for the org that ran it", async () => {
    const day = '2026-10-15';
    const book = (ws: string, micros: number, operatorKey: boolean) =>
      db.pool.query(
        `INSERT INTO ai_cost_ledger (workspace_id, workflow_id, run_id, step_seq, attempt, call_no,
           node_id, model_requested, model_returned, prompt_tokens, completion_tokens, cost_micros,
           cost_source, created_at, operator_key)
         VALUES ($1, 'wf_x', $2, 1, 1, 1, 'n1', 'm', 'm', 1, 1, $3, 'provider', $4, $5)`,
        [ws, newRunId(), micros, `${day}T12:00:00Z`, operatorKey],
      );
    await book('ws_b1', 700, true);
    await book('ws_b2', 300, false);
    await book('ws_default', 50, false);
    await usage.rollupDay(day);
    const res = await db.pool.query<{ org_id: string; meter: string; value: string }>(
      `SELECT org_id, meter, value FROM org_usage_daily WHERE day = $1 ORDER BY org_id, meter`,
      [day],
    );
    expect(res.rows).toEqual([
      { org_id: 'org_b', meter: 'ai_operator_spend_micros', value: '700' },
      { org_id: 'org_b', meter: 'ai_spend_micros', value: '1000' },
      // An org with no operator-key spend gets no row for it.
      { org_id: 'org_default', meter: 'ai_spend_micros', value: '50' },
    ]);
    expect(await usage.recountDay(day)).toEqual([]);
  });
  it("REQ-754: the operator's calls outside runs (eval, embedding, compile) count in both AI meters, priced from ai_prices when not given", async () => {
    const day = new Date().toISOString().slice(0, 10);
    const kdb = createDb(db.pool);
    const b1 = createOperatorUsageRepository(kdb, { workspaceId: 'ws_b1' });
    await b1.book({
      origin: 'eval',
      ref: 'evr_1',
      model: 'm',
      promptTokens: 1,
      completionTokens: 1,
      costMicros: 40n,
    });
    // 1,000 in and 200 out at gpt-6-luna's $0.10 and $0.50 a million: 100 + 100 micros.
    await b1.book({
      origin: 'compile',
      ref: 'wf_nl_1',
      model: 'gpt-6-luna-2026-09-22',
      modelRequested: 'gpt-6-luna',
      promptTokens: 1_000,
      completionTokens: 200,
    });
    // Nothing prices this one: its tokens are kept and it counts as zero.
    await createOperatorUsageRepository(kdb, { workspaceId: 'ws_b2' }).book({
      origin: 'embedding',
      ref: 'handbook',
      model: 'unpriced-embedder',
      promptTokens: 9,
      completionTokens: 0,
    });
    const rows = await db.pool.query<{ origin: string; cost_micros: string | null }>(
      `SELECT origin, cost_micros FROM ai_operator_usage ORDER BY id`,
    );
    expect(rows.rows).toEqual([
      { origin: 'eval', cost_micros: '40' },
      { origin: 'compile', cost_micros: '200' },
      { origin: 'embedding', cost_micros: null },
    ]);
    await usage.rollupDay(day);
    const res = await db.pool.query<{ meter: string; value: string }>(
      `SELECT meter, value FROM org_usage_daily WHERE day = $1 AND org_id = 'org_b'
        AND meter LIKE 'ai_%' ORDER BY meter`,
      [day],
    );
    expect(res.rows).toEqual([
      { meter: 'ai_operator_spend_micros', value: '240' },
      { meter: 'ai_spend_micros', value: '240' },
    ]);
    expect(await usage.recountDay(day)).toEqual([]);
  });
  it('REQ-754: a model name past the 200-character column is cut by character, and an empty one is booked as unknown, so the booking never fails', async () => {
    const kdb = createDb(db.pool);
    const b2 = createOperatorUsageRepository(kdb, { workspaceId: 'ws_b2' });
    const long = 'é'.repeat(150) + 'x'.repeat(150);
    await b2.book({
      origin: 'eval',
      ref: 'evr_long',
      model: long,
      modelRequested: long,
      promptTokens: 1,
      completionTokens: 1,
      costMicros: 1n,
    });
    await b2.book({
      origin: 'eval',
      ref: 'evr_empty',
      model: '',
      promptTokens: 1,
      completionTokens: 0,
    });
    const rows = await db.pool.query<{ ref: string; model: string; n: number }>(
      `SELECT ref, model, char_length(model) AS n FROM ai_operator_usage
        WHERE ref IN ('evr_long', 'evr_empty') ORDER BY id`,
    );
    expect(rows.rows).toEqual([
      { ref: 'evr_long', model: 'é'.repeat(150) + 'x'.repeat(50), n: 200 },
      { ref: 'evr_empty', model: 'unknown', n: 7 },
    ]);
  });
});
