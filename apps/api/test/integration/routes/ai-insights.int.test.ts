import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AiInsights, ErrorBody } from '@relay/contract';
import { AUTH, startApi, type ApiHarness } from '../../support/api-harness.js';

// REQ-599 part one, D-1741: GET /ai/insights reads last week's ledger, the forecast's budgets and
// the open spend flags, and answers facts, suggestions and a templated summary.

let prod: ApiHarness;
let noFlags: ApiHarness;
let off: ApiHarness;
let graded: ApiHarness;

const ledger = (h: ApiHarness, sql: string): Promise<unknown> =>
  // Rows are written as the owner: only workers insert them in production.
  h.tdb.pool.query(
    `INSERT INTO ai_cost_ledger (workspace_id, workflow_id, run_id, step_seq, attempt, call_no,
       node_id, model_requested, model_returned, prompt_tokens, completion_tokens, cost_micros,
       cost_source, created_at) ${sql}`,
  );

const PROD = { RELAY_PROFILE: 'production', RELAY_COST_LEDGER: 'true', RELAY_AI_INSIGHTS: 'true' };

beforeAll(async () => {
  [prod, noFlags, off, graded] = await Promise.all([
    startApi({ env: { ...PROD, RELAY_SPEND_ANOMALIES: 'true', RELAY_AI_BUDGETS: 'true' } }),
    startApi({ env: PROD }),
    startApi({ env: { RELAY_PROFILE: 'production', RELAY_COST_LEDGER: 'true' } }),
    startApi(),
  ]);
  for (const h of [prod, noFlags]) {
    await h.tdb.pool.query(
      `INSERT INTO ai_prices (model, effective_from, input_per_million_micros,
         output_per_million_micros, source)
       VALUES ('big', '2026-01-01T00:00:00Z', 3000000, 15000000, 'test'),
              ('small', '2026-01-01T00:00:00Z', 150000, 600000, 'test')`,
    );
    // Week of 23 to 29 November: wf_a on big with a dear repair call, wf_b on small.
    await ledger(
      h,
      `VALUES
        ('ws_default', 'wf_a', 'run_a1', 1, 1, 1, 'n', 'big', 'big', 1000000, 100000, 4500000,
         'provider', timestamptz '2026-11-24T10:00:00Z'),
        ('ws_default', 'wf_a', 'run_a1', 1, 1, 2, 'n', 'big', 'big', 1000000, 100000, 4500000,
         'provider', timestamptz '2026-11-24T10:00:01Z'),
        ('ws_default', 'wf_b', 'run_b1', 1, 1, 1, 'n', 'small', 'small', 1000, 100, 500000,
         'provider', timestamptz '2026-11-26T10:00:00Z'),
        ('ws_default', 'wf_a', 'run_a0', 1, 1, 1, 'n', 'big', 'big', 1, 1, 6000000,
         'provider', timestamptz '2026-11-18T10:00:00Z'),
        ('ws_other', 'wf_x', 'run_x1', 1, 1, 1, 'n', 'big', 'big', 1, 1, 99000000,
         'provider', timestamptz '2026-11-25T10:00:00Z')`,
    );
  }
  await prod.tdb.pool.query(
    `INSERT INTO ai_spend_anomalies (id, workspace_id, subject_kind, subject, day, metric,
       value_micros, median_micros, score, driver, factors)
     VALUES ('san_${'a'.repeat(32)}', 'ws_default', 'workflow', 'wf_a', '2026-11-24',
             'daily_spend', 9000000, 100000, 12.5, 'repair_calls', '{}')`,
  );
});
afterAll(async () => {
  await Promise.all([prod.close(), noFlags.close(), off.close(), graded.close()]);
});

const get = (h: ApiHarness, query = '') =>
  h.app.inject({ method: 'GET', url: `/ai/insights${query}`, headers: AUTH });

describe('AI spend insights (REQ-599 part one)', () => {
  it('REQ-599: answers the week against the week before, the dearest workflows and a templated summary', async () => {
    const res = await get(prod, '?as_of=2026-11-30');
    expect(res.statusCode, res.body).toBe(200);
    const body = AiInsights.parse(res.json());
    expect(body).toMatchObject({
      from: '2026-11-23',
      to: '2026-11-29',
      week_micros: '9500000',
      prior_week_micros: '6000000',
      change_pct: 58,
      open_anomalies: 1,
    });
    expect(
      body.workflows.map((w) => [w.workflow_id, w.week_micros, w.repair_micros, w.top_model]),
    ).toEqual([
      ['wf_a', '9000000', '4500000', 'big'],
      ['wf_b', '500000', '0', 'small'],
    ]);
    // The open flag first, then savings dearest first: wf_a paid $9.00 on big for 2M prompt and
    // 0.2M completion tokens, which cost 0.30 + 0.12 on small, so the saving is 8.58.
    expect(body.suggestions).toEqual([
      { kind: 'review_anomalies', count: 1, link: '#/ai/usage' },
      {
        kind: 'cheaper_model',
        workflow_id: 'wf_a',
        model: 'big',
        cheaper_model: 'small',
        saving_micros: '8580000',
        link: '#/workflows/wf_a',
      },
      {
        kind: 'cap_repair_calls',
        workflow_id: 'wf_a',
        saving_micros: '4500000',
        link: '#/workflows/wf_a',
      },
    ]);
    expect(body.summary.source).toBe('template');
    expect(body.summary.text).toContain('AI spend from 2026-11-23 to 2026-11-29 was $9.50.');
    expect(body.summary.text).toContain('That is up 58% from $6.00 the week before.');
  });

  it('REQ-599: a budget the forecast says is reached becomes a suggestion, and open flags need RELAY_SPEND_ANOMALIES', async () => {
    await prod.tdb.pool.query(
      `INSERT INTO ai_budgets (workspace_id, scope, workflow_id, limit_micros)
       VALUES ('ws_default', 'workflow', 'wf_a', 1000000)`,
    );
    const body = AiInsights.parse((await get(prod, '?as_of=2026-11-30')).json());
    expect(body.suggestions[0]).toEqual({
      kind: 'budget_change',
      workflow_id: 'wf_a',
      status: 'hit',
      hit_on: '2026-11-18',
      link: '#/ai/usage',
    });
    // The week of 24 to 30 November: its budgets are November's, not those of 1 December.
    const boundary = AiInsights.parse((await get(prod, '?as_of=2026-12-01')).json());
    expect(boundary.suggestions[0]).toMatchObject({ kind: 'budget_change', hit_on: '2026-11-18' });
    const without = AiInsights.parse((await get(noFlags, '?as_of=2026-11-30')).json());
    expect(without.open_anomalies).toBeNull();
    expect(without.suggestions.map((s) => s.kind)).toEqual(['cheaper_model', 'cap_repair_calls']);
  });

  it('REQ-599: refuses a day after today or a malformed one, and changes nothing', async () => {
    const before = await prod.tdb.pool.query<{ n: string }>(
      `SELECT (SELECT count(*) FROM audit_events) + (SELECT count(*) FROM ai_budgets) AS n`,
    );
    for (const q of ['?as_of=2999-01-01', '?as_of=yesterday', '?as_of=2026-11-30T00:00:00Z']) {
      const res = await get(prod, q);
      expect(res.statusCode, q).toBe(400);
      expect(ErrorBody.parse(res.json()).error.code).toBe('invalid_request');
    }
    expect((await get(prod)).statusCode).toBe(200);
    const after = await prod.tdb.pool.query<{ n: string }>(
      `SELECT (SELECT count(*) FROM audit_events) + (SELECT count(*) FROM ai_budgets) AS n`,
    );
    expect(after.rows).toEqual(before.rows);
  });

  it('REQ-599: without RELAY_AI_INSIGHTS, and always under graded, the route is not served', async () => {
    expect((await get(off)).statusCode).toBe(404);
    expect((await get(graded)).statusCode).toBe(404);
  });
});
