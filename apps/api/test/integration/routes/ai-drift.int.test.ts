import { pino } from 'pino';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  AiDriftWebhookPayload,
  AiEnumDriftWebhookPayload,
  AiHealth,
  OutboundWebhookBody,
  WebhookWithSecret,
} from '@relay/contract';
import {
  createAiDriftRepository,
  createUnitOfWork,
  createWebhookDeriveRepository,
  DEFAULT_SCOPE,
  type AiEnumDrift,
} from '@relay/db';
import {
  createAiDriftSweeper,
  type AiDriftSweeper,
} from '../../../src/services/ai-drift-service.js';
import { AUTH, startApi, type ApiHarness } from '../../support/api-harness.js';

// REQ-376 part two, D-1812: the daily ai step drift sweep, its deliveries and the health read.

const JSON_AUTH = { ...AUTH, 'content-type': 'application/json' };
const KEK = Buffer.alloc(32, 9);
const DAY_MS = 86_400_000;
// One clock for the whole file, so a run that crosses UTC midnight still judges the day it seeded.
const NOW = Date.now();

let prod: ApiHarness;
let off: ApiHarness;
/** The sweep as wired, on the file's clock: the wired one reads the database's (D-2951). */
let sweeper: AiDriftSweeper;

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
  sweeper = createAiDriftSweeper({
    uow: createUnitOfWork(prod.db, (ex) => ({
      aiDrift: createAiDriftRepository(ex, DEFAULT_SCOPE),
      webhookDerive: createWebhookDeriveRepository(ex),
    })),
    workspaceId: DEFAULT_SCOPE.workspaceId,
    everyMs: DAY_MS,
    notify: true,
    log: pino({ level: 'silent' }),
    now: () => new Date(NOW),
  });
});
afterAll(async () => {
  await Promise.all([prod.close(), off.close()]);
});

/** Midday UTC `daysAgo` days before today, today as the sweep sees it (a minute settles first). */
const midday = (daysAgo: number): Date => {
  const today = Math.floor((NOW - 60_000) / DAY_MS) * DAY_MS;
  return new Date(today - daysAgo * DAY_MS + DAY_MS / 2);
};
/** The UTC day the sweep judges: yesterday on the file's clock. */
const JUDGED = midday(1).toISOString().slice(0, 10);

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

/**
 * One run of `workflowId` created at `at` whose definition declares `enumValues` for `node`'s
 * output field `queue`, holding one succeeded ai step per answer in `answers` (value: count).
 */
async function enumRun(
  h: ApiHarness,
  workflowId: string,
  node: string,
  at: Date,
  enumValues: readonly string[],
  answers: Readonly<Record<string, number>>,
): Promise<void> {
  runs += 1;
  const id = `run_adr_${String(runs).padStart(4, '0')}`;
  const snapshot = {
    nodes: [
      {
        id: node,
        type: 'ai',
        params: {
          output_schema: {
            type: 'object',
            properties: { queue: { type: 'string', enum: enumValues }, note: { type: 'string' } },
          },
        },
      },
    ],
  };
  await h.tdb.pool.query(
    `INSERT INTO runs (id, workflow_id, definition_snapshot, trigger_type, status, created_at, finished_at)
     VALUES ($1, $2, $3::jsonb, 'manual', 'succeeded', $4, $4)`,
    [id, workflowId, JSON.stringify(snapshot), at],
  );
  const values = Object.entries(answers).flatMap(([v, n]) => Array.from({ length: n }, () => v));
  await h.tdb.pool.query(
    `INSERT INTO steps (run_id, step_seq, node_id, node_type, status, output, attempts)
     SELECT $1, g, $2, 'ai', 'succeeded',
            jsonb_build_object('queue', ($3::text[])[g], 'note', 'free text ' || g),
            '[{"kind":"ai_call","call":1}]'::jsonb
     FROM generate_series(1, cardinality($3::text[])) g`,
    [id, node, values],
  );
}

/** One run with a raw definition snapshot and one succeeded ai step of `node` per output. */
async function rawRun(
  h: ApiHarness,
  workflowId: string,
  node: string,
  at: Date,
  snapshot: unknown,
  outputs: readonly unknown[],
): Promise<void> {
  runs += 1;
  const id = `run_adr_${String(runs).padStart(4, '0')}`;
  await h.tdb.pool.query(
    `INSERT INTO runs (id, workflow_id, definition_snapshot, trigger_type, status, created_at, finished_at)
     VALUES ($1, $2, $3::jsonb, 'manual', 'succeeded', $4, $4)`,
    [id, workflowId, JSON.stringify(snapshot), at],
  );
  await h.tdb.pool.query(
    `INSERT INTO steps (run_id, step_seq, node_id, node_type, status, output, attempts)
     SELECT $1, o.n, $2, 'ai', 'succeeded', o.v, '[{"kind":"ai_call","call":1}]'::jsonb
     FROM jsonb_array_elements($3::jsonb) WITH ORDINALITY AS o(v, n)`,
    [id, node, JSON.stringify(outputs)],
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
  let enumHook = '';
  let firstEnums: readonly AiEnumDrift[] = [];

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
    enumHook = await made({
      url: 'https://hooks.example.test/enum',
      event_types: ['ai.enum_drift'],
    });
    // route: refund takes 16 of 40 declared answers yesterday (0.40) against 2 of 100 (0.02).
    // 30 answers of "legal", outside the run's enum, don't count: with them it would be 16 of 70.
    const queues = ['billing', 'refund', 'tech'];
    await enumRun(prod, 'wf_support_triage', 'route', yesterday, queues, {
      refund: 16,
      billing: 24,
      legal: 30,
    });
    await enumRun(prod, 'wf_support_triage', 'route', lastWeek, queues, { refund: 2, billing: 98 });
    // tone: angry rises from 0.15 to 0.30, only 0.15 higher: not flagged.
    const moods = ['calm', 'angry'];
    await enumRun(prod, 'wf_expense_approval', 'tone', yesterday, moods, { angry: 6, calm: 14 });
    await enumRun(prod, 'wf_expense_approval', 'tone', lastWeek, moods, { angry: 15, calm: 85 });
    // A value from a run whose enum doesn't declare it isn't counted for that run.
    await enumRun(prod, 'wf_expense_approval', 'tone', yesterday, ['calm'], { angry: 40 });
    // Odd shapes never stop a day's rollup; only declared scalar answers count.
    const node = (params: unknown) => ({ nodes: [{ id: 'odd', type: 'ai', params }] });
    const schema = (properties: unknown) => node({ output_schema: { properties } });
    await rawRun(prod, 'wf_runaway', 'odd', yesterday, { nodes: 'not a list' }, [{ q: 'a' }]);
    await rawRun(prod, 'wf_runaway', 'odd', yesterday, schema(['not', 'an', 'object']), [
      { q: 'a' },
    ]);
    await rawRun(prod, 'wf_runaway', 'odd', yesterday, schema({ q: { enum: 'a' } }), [{ q: 'a' }]);
    const long = 'x'.repeat(300);
    await rawRun(
      prod,
      'wf_runaway',
      'odd',
      yesterday,
      schema({ q: { enum: [{ a: 1 }, ['a'], long, 1.0, null, true] } }),
      [
        { q: { a: 1 } },
        { q: ['a'] },
        { q: long },
        { q: 1 },
        { q: 1.0 },
        { q: null },
        { q: true },
        'text',
        [1],
      ],
    );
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
    expect(prod.aiDrift, 'the drift sweep is not wired').toBeDefined();
    const [a, b] = await Promise.all([sweeper.sweep(), sweeper.sweep()]);
    const flags = [...a.drifts, ...b.drifts];
    firstEnums = [...a.enumDrifts, ...b.enumDrifts];
    expect(flags.map((f) => [f.workflowId, f.nodeId, f.steps, f.troubled]).sort()).toEqual([
      ['wf_runaway', 'old_trouble', 20, 10],
      ['wf_slow_fulfillment', 'midnight_in', 20, 20],
      ['wf_slow_fulfillment', 'on_line', 20, 4],
      ['wf_support_triage', 'classify', 20, 6],
    ]);
    expect(flags.every((f) => f.day === JUDGED)).toBe(true);
    expect(await sweeper.sweep()).toEqual({ drifts: [], enumDrifts: [] });
    const marks = await prod.tdb.pool.query(`SELECT flags FROM ai_health_drift_days`);
    expect(marks.rows).toEqual([{ flags: 4 }]);
  });

  it('REQ-376: flags an enum value whose share jumped, counting only values the run declares, once', async () => {
    expect(
      firstEnums.map((f) => [
        f.workflowId,
        f.nodeId,
        f.field,
        f.value,
        f.count,
        f.total,
        f.baselineCount,
        f.baselineTotal,
      ]),
    ).toEqual([['wf_support_triage', 'route', 'queue', '"refund"', 16, 40, 2, 100]]);
    const rows = await prod.tdb.pool.query<{
      endpoint_id: string;
      event_id: string;
      payload: unknown;
    }>(
      `SELECT endpoint_id, event_id, payload FROM webhook_deliveries WHERE event_type = 'ai.enum_drift'`,
    );
    expect(rows.rows.map((r) => r.endpoint_id)).toEqual([enumHook]);
    const sent = rows.rows[0];
    expect(sent?.event_id).toMatch(/^0-3\d{19}$/);
    expect(OutboundWebhookBody.safeParse(sent?.payload).success).toBe(true);
    expect(AiEnumDriftWebhookPayload.parse(sent?.payload).data).toMatchObject({
      workflow_id: 'wf_support_triage',
      node_id: 'route',
      field: 'queue',
      value: '"refund"',
      share: 0.4,
      baseline_share: 0.02,
      count: 16,
      total: 40,
      baseline_count: 2,
      baseline_total: 100,
    });
    // The rollup holds declared answers only, per value.
    const rolled = await prod.tdb.pool.query<{ value: string; count: number }>(
      `SELECT value, sum(count)::int AS count FROM ai_enum_daily
       WHERE node_id = 'tone' AND day = $1::date
       GROUP BY value ORDER BY value`,
      [JUDGED],
    );
    expect(rolled.rows).toEqual([
      { value: '"angry"', count: 6 },
      { value: '"calm"', count: 14 },
    ]);
  });

  it('REQ-376: odd snapshot and output shapes never stop the enum rollup; only declared scalars count', async () => {
    const rolled = await prod.tdb.pool.query<{ value: string; count: number }>(
      `SELECT value, count FROM ai_enum_daily WHERE node_id = 'odd' ORDER BY value`,
    );
    // 1 and 1.0 count as the declared 1 (stored as declared); objects, arrays and the long string
    // don't count.
    expect(rolled.rows).toEqual([
      { value: '1', count: 2 },
      { value: 'null', count: 1 },
      { value: 'true', count: 1 },
    ]);
    const marked = await prod.tdb.pool.query(
      `SELECT 1 FROM ai_enum_daily_days WHERE day = $1::date`,
      [JUDGED],
    );
    expect(marked.rows).toHaveLength(1);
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
      day: JUDGED,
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

  it('REQ-376: with RELAY_AI_DRIFT off there is no sweep, no drift and no subscribing to either drift event', async () => {
    expect(off.aiDrift).toBeUndefined();
    const res = await endpoint(off, {
      url: 'https://hooks.example.test/drift',
      event_types: ['ai.health_drift'],
    });
    expect(res.statusCode, res.body).toBe(400);
    expect(res.body).toContain('needs RELAY_AI_DRIFT');
    const enums = await endpoint(off, {
      url: 'https://hooks.example.test/enum',
      event_types: ['ai.enum_drift'],
    });
    expect(enums.statusCode, enums.body).toBe(400);
    expect(enums.body).toContain('ai.enum_drift needs RELAY_AI_DRIFT');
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
      `SELECT ($1::date + 1 - day) AS ago FROM ai_health_daily_days ORDER BY day`,
      [JUDGED],
    );
    // Yesterday and the 7 days before, nothing older and not today.
    expect(days.rows.map((r) => r.ago)).toEqual([8, 7, 6, 5, 4, 3, 2, 1]);
    const classify = await prod.tdb.pool.query<{ ago: number; steps: number; troubled: number }>(
      `SELECT ($1::date + 1 - day) AS ago, steps, troubled FROM ai_health_daily
       WHERE workflow_id = 'wf_support_triage' AND node_id = 'classify' ORDER BY day`,
      [JUDGED],
    );
    expect(classify.rows).toEqual([
      { ago: 4, steps: 50, troubled: 5 },
      { ago: 1, steps: 20, troubled: 6 },
    ]);
    const old = await prod.tdb.pool.query(
      `SELECT 1 FROM ai_health_daily WHERE node_id = 'old_trouble' AND day < $1::date - 7`,
      [JUDGED],
    );
    expect(old.rows).toEqual([]);

    // A day with a run still open isn't rolled up: it is counted from its steps, so steps that
    // end later still count. Once every run of the day has finished, the day is rolled.
    await prod.tdb.pool.query(`DELETE FROM ai_health_drift_days`);
    await prod.tdb.pool.query(`DELETE FROM ai_health_daily WHERE day = $1::date`, [JUDGED]);
    await prod.tdb.pool.query(`DELETE FROM ai_health_daily_days WHERE day = $1::date`, [JUDGED]);
    await aiRun(prod, 'wf_expense_approval', 'mild', midday(1), { steps: 20, invalid: 20 });
    const held = `run_adr_${String(runs).padStart(4, '0')}`;
    await prod.tdb.pool.query(
      `UPDATE runs SET status = 'waiting_approval', finished_at = NULL WHERE id = $1`,
      [held],
    );
    const live = (await sweeper.sweep()).drifts;
    expect(live.map((f) => [f.nodeId, f.steps, f.troubled])).toEqual([['mild', 40, 23]]);
    const yesterday = `SELECT 1 FROM ai_health_daily_days WHERE day = $1::date`;
    expect((await prod.tdb.pool.query(yesterday, [JUDGED])).rows).toEqual([]);

    await prod.tdb.pool.query(
      `UPDATE runs SET status = 'succeeded', finished_at = created_at WHERE id = $1`,
      [held],
    );
    await prod.tdb.pool.query(`DELETE FROM ai_health_drift_days`);
    // Already recorded, so nothing new; the day is now rolled with the late steps in it.
    expect(await sweeper.sweep()).toEqual({ drifts: [], enumDrifts: [] });
    expect((await prod.tdb.pool.query(yesterday, [JUDGED])).rows).toHaveLength(1);
    const mild = await prod.tdb.pool.query(
      `SELECT steps, troubled FROM ai_health_daily
       WHERE node_id = 'mild' AND day = $1::date`,
      [JUDGED],
    );
    expect(mild.rows).toEqual([{ steps: 40, troubled: 23 }]);
  });
});

describe('the wired drift sweep (REQ-376, #1359)', () => {
  let wired: ApiHarness;
  /** The day the wired sweep judges by the database's clock when seeding, and the day after. */
  let day = '';
  let next = '';

  beforeAll(async () => {
    wired = await startApi({
      env: {
        RELAY_PROFILE: 'production',
        RELAY_SECRETS: 'true',
        RELAY_SECRETS_KEK: KEK.toString('base64'),
        RELAY_AI_DRIFT: 'true',
      },
    });
    await wired.seed();
    const read = await wired.tdb.pool.query<{ day: string; next: string }>(
      `SELECT to_char(d - 1, 'YYYY-MM-DD') AS day, to_char(d, 'YYYY-MM-DD') AS next
       FROM (SELECT ((now() - interval '1 minute') AT TIME ZONE 'UTC')::date AS d) t`,
    );
    day = read.rows[0]?.day ?? '';
    next = read.rows[0]?.next ?? '';
    const at = (d: string, daysBack = 0) =>
      new Date(Date.parse(`${d}T12:00:00Z`) - daysBack * DAY_MS);
    // early drifts on `day`, late on the day after: whichever day the sweep lands on, one flags.
    await aiRun(wired, 'wf_support_triage', 'early', at(day), { steps: 20, invalid: 20 });
    await aiRun(wired, 'wf_support_triage', 'early', at(day, 3), { steps: 50 });
    await aiRun(wired, 'wf_support_triage', 'late', at(next), { steps: 20, invalid: 20 });
    await aiRun(wired, 'wf_support_triage', 'late', at(day, 3), { steps: 50 });
  });
  afterAll(async () => {
    await wired.close();
  });

  it('REQ-376: the wired sweep on the real clock judges the database clock day, either side of UTC midnight', async () => {
    const sweeper = wired.aiDrift;
    if (sweeper === undefined) throw new Error('the drift sweep is not wired');
    const { drifts } = await sweeper.sweep();
    expect(drifts).toHaveLength(1);
    const flag = drifts[0];
    expect([day, next]).toContain(flag?.day);
    expect([flag?.nodeId, flag?.steps, flag?.troubled]).toEqual([
      flag?.day === day ? 'early' : 'late',
      20,
      20,
    ]);
    const marks = await wired.tdb.pool.query(
      `SELECT flags FROM ai_health_drift_days WHERE day = $1::date`,
      [flag?.day],
    );
    expect(marks.rows).toEqual([{ flags: 1 }]);
  });
});
