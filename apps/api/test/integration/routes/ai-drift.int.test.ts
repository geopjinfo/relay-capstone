import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  AiDriftWebhookPayload,
  AiHealth,
  OutboundWebhookBody,
  WebhookWithSecret,
} from '@relay/contract';
import { AUTH, startApi, type ApiHarness } from '../../support/api-harness.js';

// REQ-376 part two, D-1812: the daily ai step drift sweep, its deliveries and the health read.

const JSON_AUTH = { ...AUTH, 'content-type': 'application/json' };
const KEK = Buffer.alloc(32, 9);
const DAY_MS = 86_400_000;

let prod: ApiHarness;
let off: ApiHarness;

beforeAll(async () => {
  const webhooks = {
    RELAY_PROFILE: 'production',
    RELAY_SECRETS: 'true',
    RELAY_SECRETS_KEK: KEK.toString('base64'),
    RELAY_WEBHOOKS: 'true',
  };
  [prod, off] = await Promise.all([
    startApi({ env: { ...webhooks, RELAY_AI_DRIFT: 'true' } }),
    startApi({ env: webhooks }),
  ]);
  await Promise.all([prod.seed(), off.seed()]);
});
afterAll(async () => {
  await Promise.all([prod.close(), off.close()]);
});

/** Midday UTC `daysAgo` days before today, today as the sweep sees it (a minute settles first). */
const midday = (daysAgo: number): Date => {
  const today = Math.floor((Date.now() - 60_000) / DAY_MS) * DAY_MS;
  return new Date(today - daysAgo * DAY_MS + DAY_MS / 2);
};

let runs = 0;
/**
 * One run of `workflowId` created at `at`, holding `steps` ended ai steps of `node`: the first
 * `repaired` succeed after the repair call, the next `invalid` fail on the schema, the next
 * `timeouts` fail otherwise, and the rest pass.
 */
async function aiRun(
  h: ApiHarness,
  workflowId: string,
  node: string,
  at: Date,
  counts: { steps: number; repaired?: number; invalid?: number; timeouts?: number },
): Promise<void> {
  runs += 1;
  const id = `run_adr_${String(runs).padStart(4, '0')}`;
  await h.tdb.pool.query(
    `INSERT INTO runs (id, workflow_id, definition_snapshot, trigger_type, status, created_at, finished_at)
     VALUES ($1, $2, '{}'::jsonb, 'manual', 'succeeded', $3, $3)`,
    [id, workflowId, at],
  );
  const repaired = counts.repaired ?? 0;
  const invalid = counts.invalid ?? 0;
  const timeouts = counts.timeouts ?? 0;
  await h.tdb.pool.query(
    `INSERT INTO steps (run_id, step_seq, node_id, node_type, status, error, attempts)
     SELECT $1, g, $2, 'ai',
            CASE WHEN g > $3 AND g <= $3 + $4 + $5 THEN 'failed' ELSE 'succeeded' END,
            CASE WHEN g > $3 AND g <= $3 + $4 THEN '{"code":"ai_output_invalid"}'::jsonb
                 WHEN g > $3 + $4 AND g <= $3 + $4 + $5 THEN '{"code":"upstream_timeout"}'::jsonb END,
            CASE WHEN g <= $3 THEN '[{"kind":"ai_call","call":1},{"kind":"ai_call","call":2}]'::jsonb
                 ELSE '[{"kind":"ai_call","call":1}]'::jsonb END
     FROM generate_series(1, $6::int) g`,
    [id, node, repaired, invalid, timeouts, counts.steps],
  );
}

async function endpoint(h: ApiHarness, body: Record<string, unknown>) {
  return h.app.inject({
    method: 'POST',
    url: '/webhooks',
    headers: JSON_AUTH,
    payload: JSON.stringify(body),
  });
}

const health = async (h: ApiHarness, workflowId: string) => {
  const res = await h.app.inject({
    method: 'GET',
    url: `/workflows/${workflowId}/ai-health`,
    headers: AUTH,
  });
  expect(res.statusCode, res.body).toBe(200);
  return AiHealth.parse(JSON.parse(res.body));
};

describe('ai step drift sweep (REQ-376 part two)', () => {
  let drift = '';
  let scopedElsewhere = '';
  let scopedHere = '';

  beforeAll(async () => {
    const made = async (body: Record<string, unknown>) => {
      const res = await endpoint(prod, body);
      expect(res.statusCode, res.body).toBe(201);
      return WebhookWithSecret.parse(JSON.parse(res.body)).id;
    };
    drift = await made({
      url: 'https://hooks.example.test/drift',
      event_types: ['ai.health_drift'],
    });
    scopedElsewhere = await made({
      url: 'https://hooks.example.test/expense',
      event_types: ['ai.health_drift'],
      workflow_id: 'wf_expense_approval',
    });
    const yesterday = midday(1);
    const lastWeek = midday(4);
    scopedHere = await made({
      url: 'https://hooks.example.test/triage',
      event_types: ['ai.health_drift'],
      workflow_id: 'wf_support_triage',
    });
    // classify: 0.30 yesterday (4 repaired, 2 schema failures, timeouts don't count) against 0.10.
    await aiRun(prod, 'wf_support_triage', 'classify', yesterday, {
      steps: 20,
      repaired: 4,
      invalid: 2,
      timeouts: 5,
    });
    await aiRun(prod, 'wf_support_triage', 'classify', lastWeek, { steps: 50, repaired: 5 });
    // Exactly on the line: 0.20 against 0.10 is 0.10 higher and twice the rate.
    await aiRun(prod, 'wf_slow_fulfillment', 'on_line', yesterday, { steps: 20, invalid: 4 });
    await aiRun(prod, 'wf_slow_fulfillment', 'on_line', lastWeek, { steps: 50, invalid: 5 });
    // 0.15 against 0.10: not 0.10 higher.
    await aiRun(prod, 'wf_expense_approval', 'mild', yesterday, { steps: 20, repaired: 3 });
    await aiRun(prod, 'wf_expense_approval', 'mild', lastWeek, { steps: 50, repaired: 5 });
    // Too few steps yesterday, however bad.
    await aiRun(prod, 'wf_runaway', 'sparse', yesterday, { steps: 19, invalid: 19 });
    await aiRun(prod, 'wf_runaway', 'sparse', lastWeek, { steps: 50 });
    // A clean week only if older runs stay out: 9 days back is outside the 7 days.
    await aiRun(prod, 'wf_runaway', 'old_trouble', yesterday, { steps: 20, invalid: 10 });
    await aiRun(prod, 'wf_runaway', 'old_trouble', lastWeek, { steps: 50 });
    await aiRun(prod, 'wf_runaway', 'old_trouble', midday(9), { steps: 500, invalid: 500 });
    // Today isn't judged yet.
    await aiRun(prod, 'wf_expense_approval', 'today', midday(0), { steps: 20, invalid: 20 });
    await aiRun(prod, 'wf_expense_approval', 'today', lastWeek, { steps: 50 });
    // UTC day edges. A run at 00:00:00.000 belongs to that day: 19 + 1 make the 20 steps needed.
    const start = new Date(yesterday.getTime() - DAY_MS / 2);
    await aiRun(prod, 'wf_slow_fulfillment', 'midnight_in', yesterday, { steps: 19, invalid: 19 });
    await aiRun(prod, 'wf_slow_fulfillment', 'midnight_in', start, { steps: 1, invalid: 1 });
    await aiRun(prod, 'wf_slow_fulfillment', 'midnight_in', lastWeek, { steps: 50 });
    // One millisecond before the day starts is the baseline's, so this clean day isn't flagged.
    await aiRun(prod, 'wf_slow_fulfillment', 'midnight_out', yesterday, { steps: 20 });
    await aiRun(prod, 'wf_slow_fulfillment', 'midnight_out', new Date(start.getTime() - 1), {
      steps: 20,
      invalid: 20,
    });
    await aiRun(prod, 'wf_slow_fulfillment', 'midnight_out', lastWeek, { steps: 50 });
    // The next day's 00:00:00.000 is today's, not the judged day's.
    await aiRun(prod, 'wf_slow_fulfillment', 'midnight_next', yesterday, { steps: 20 });
    await aiRun(prod, 'wf_slow_fulfillment', 'midnight_next', new Date(start.getTime() + DAY_MS), {
      steps: 20,
      invalid: 20,
    });
    await aiRun(prod, 'wf_slow_fulfillment', 'midnight_next', lastWeek, { steps: 50 });
  });

  it('REQ-376: flags each node whose yesterday crossed the rule, once across concurrent sweeps', async () => {
    const sweeper = prod.aiDrift;
    if (sweeper === undefined) throw new Error('the drift sweep is not wired');
    const [a, b] = await Promise.all([sweeper.sweep(), sweeper.sweep()]);
    const flags = [...a, ...b];
    expect(flags.map((f) => [f.workflowId, f.nodeId, f.steps, f.troubled]).sort()).toEqual([
      ['wf_runaway', 'old_trouble', 20, 10],
      ['wf_slow_fulfillment', 'midnight_in', 20, 20],
      ['wf_slow_fulfillment', 'on_line', 20, 4],
      ['wf_support_triage', 'classify', 20, 6],
    ]);
    expect(flags.every((f) => f.day === midday(1).toISOString().slice(0, 10))).toBe(true);
    expect(await sweeper.sweep()).toEqual([]);
    const marks = await prod.tdb.pool.query(`SELECT flags FROM ai_health_drift_days`);
    expect(marks.rows).toEqual([{ flags: 4 }]);
  });

  it('REQ-376: a day runs from 00:00:00.000 UTC up to, not including, the next midnight', async () => {
    const rows = await prod.tdb.pool.query<{ node_id: string; steps: number; troubled: number }>(
      `SELECT node_id, steps, troubled FROM ai_health_drifts
       WHERE node_id LIKE 'midnight%' ORDER BY node_id`,
    );
    expect(rows.rows).toEqual([{ node_id: 'midnight_in', steps: 20, troubled: 20 }]);
  });

  it('REQ-376: sends each flag once to endpoints subscribed to ai.health_drift for its workflow', async () => {
    const rows = await prod.tdb.pool.query<{
      endpoint_id: string;
      event_id: string;
      payload: unknown;
    }>(
      `SELECT endpoint_id, event_id, payload FROM webhook_deliveries
       WHERE event_type = 'ai.health_drift' ORDER BY event_id`,
    );
    const to = (id: string) => rows.rows.filter((r) => r.endpoint_id === id);
    expect(to(drift)).toHaveLength(4);
    expect(to(scopedElsewhere)).toHaveLength(0);
    // An endpoint scoped to a workflow gets that workflow's flag only.
    expect(to(scopedHere).map((r) => AiDriftWebhookPayload.parse(r.payload).data.node_id)).toEqual([
      'classify',
    ]);
    expect(rows.rows).toHaveLength(5);
    for (const r of rows.rows) {
      expect(r.event_id).toMatch(/^0-2\d{19}$/);
      expect(OutboundWebhookBody.safeParse(r.payload).success).toBe(true);
    }
    const classify = rows.rows
      .map((r) => AiDriftWebhookPayload.parse(r.payload).data)
      .find((d) => d.node_id === 'classify');
    expect(classify).toMatchObject({
      workflow_id: 'wf_support_triage',
      rate: 0.3,
      baseline_rate: 0.1,
      steps: 20,
      baseline_steps: 50,
    });
  });

  it('REQ-376: the health read gives a flagged node its drift and others null', async () => {
    const r = await health(prod, 'wf_support_triage');
    expect(r.nodes.find((n) => n.node_id === 'classify')?.drift).toEqual({
      day: midday(1).toISOString().slice(0, 10),
      rate: 0.3,
      baseline_rate: 0.1,
      steps: 20,
      baseline_steps: 50,
    });
    const expense = await health(prod, 'wf_expense_approval');
    expect(expense.nodes.map((n) => [n.node_id, n.drift])).toEqual(
      expect.arrayContaining([
        ['mild', null],
        ['today', null],
      ]),
    );
  });

  it('REQ-376: with RELAY_AI_DRIFT off there is no sweep, no drift and no subscribing', async () => {
    expect(off.aiDrift).toBeUndefined();
    const res = await endpoint(off, {
      url: 'https://hooks.example.test/drift',
      event_types: ['ai.health_drift'],
    });
    expect(res.statusCode, res.body).toBe(400);
    expect(res.body).toContain('needs RELAY_AI_DRIFT');
    await off.tdb.pool.query(
      `INSERT INTO ai_health_drifts (id, workspace_id, workflow_id, node_id, day, steps, troubled,
                                     baseline_steps, baseline_troubled)
       VALUES ('adr_' || repeat('a', 32), 'ws_default', 'wf_support_triage', 'classify',
               current_date - 1, 20, 6, 50, 5)`,
    );
    const r = await health(off, 'wf_support_triage');
    expect(r.nodes.every((n) => n.drift === null)).toBe(true);
  });

  it('REQ-376: rolls each closed day up once and counts a day with an open run from its steps', async () => {
    const days = await prod.tdb.pool.query<{ ago: number }>(
      `SELECT ((now() AT TIME ZONE 'UTC')::date - day) AS ago FROM ai_health_daily_days ORDER BY day`,
    );
    // Yesterday and the 7 days before, nothing older and not today.
    expect(days.rows.map((r) => r.ago)).toEqual([8, 7, 6, 5, 4, 3, 2, 1]);
    const classify = await prod.tdb.pool.query<{ ago: number; steps: number; troubled: number }>(
      `SELECT ((now() AT TIME ZONE 'UTC')::date - day) AS ago, steps, troubled FROM ai_health_daily
       WHERE workflow_id = 'wf_support_triage' AND node_id = 'classify' ORDER BY day`,
    );
    expect(classify.rows).toEqual([
      { ago: 4, steps: 50, troubled: 5 },
      { ago: 1, steps: 20, troubled: 6 },
    ]);
    const old = await prod.tdb.pool.query(
      `SELECT 1 FROM ai_health_daily WHERE node_id = 'old_trouble' AND day < now()::date - 8`,
    );
    expect(old.rows).toEqual([]);

    // A day with a run still open isn't rolled up: it is counted from its steps, so steps that
    // end later still count. Once every run of the day has finished, the day is rolled.
    await prod.tdb.pool.query(`DELETE FROM ai_health_drift_days`);
    await prod.tdb.pool.query(
      `DELETE FROM ai_health_daily WHERE day = (now() AT TIME ZONE 'UTC')::date - 1;
       DELETE FROM ai_health_daily_days WHERE day = (now() AT TIME ZONE 'UTC')::date - 1`,
    );
    await aiRun(prod, 'wf_expense_approval', 'mild', midday(1), { steps: 20, invalid: 20 });
    const held = `run_adr_${String(runs).padStart(4, '0')}`;
    await prod.tdb.pool.query(
      `UPDATE runs SET status = 'waiting_approval', finished_at = NULL WHERE id = $1`,
      [held],
    );
    const sweeper = prod.aiDrift;
    if (sweeper === undefined) throw new Error('the drift sweep is not wired');
    const live = await sweeper.sweep();
    expect(live.map((f) => [f.nodeId, f.steps, f.troubled])).toEqual([['mild', 40, 23]]);
    const yesterday = `SELECT 1 FROM ai_health_daily_days WHERE day = (now() AT TIME ZONE 'UTC')::date - 1`;
    expect((await prod.tdb.pool.query(yesterday)).rows).toEqual([]);

    await prod.tdb.pool.query(
      `UPDATE runs SET status = 'succeeded', finished_at = created_at WHERE id = $1`,
      [held],
    );
    await prod.tdb.pool.query(`DELETE FROM ai_health_drift_days`);
    // Already recorded, so nothing new; the day is now rolled with the late steps in it.
    expect(await sweeper.sweep()).toEqual([]);
    expect((await prod.tdb.pool.query(yesterday)).rows).toHaveLength(1);
    const mild = await prod.tdb.pool.query(
      `SELECT steps, troubled FROM ai_health_daily
       WHERE node_id = 'mild' AND day = (now() AT TIME ZONE 'UTC')::date - 1`,
    );
    expect(mild.rows).toEqual([{ steps: 40, troubled: 23 }]);
  });
});
