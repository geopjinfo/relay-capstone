import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AiSpendForecast, ErrorBody } from '@relay/contract';
import { AUTH, startApi, type ApiHarness } from '../../support/api-harness.js';

// REQ-429, D-1500/D-1501: GET /stats/ai-spend/forecast projects this UTC month's spend from the
// cost ledger and dates each monthly budget, read in one snapshot.

let prod: ApiHarness;
let off: ApiHarness;
let graded: ApiHarness;

const ledger = (sql: string): Promise<unknown> =>
  // Rows are written as the owner: only workers insert them in production.
  prod.tdb.pool.query(
    `INSERT INTO ai_cost_ledger (workspace_id, workflow_id, run_id, step_seq, attempt, call_no,
       node_id, model_requested, model_returned, prompt_tokens, completion_tokens, cost_micros,
       cost_source, created_at) ${sql}`,
  );

beforeAll(async () => {
  [prod, off, graded] = await Promise.all([
    startApi({ env: { RELAY_PROFILE: 'production', RELAY_COST_LEDGER: 'true' } }),
    startApi({ env: { RELAY_PROFILE: 'production' } }),
    startApi(),
  ]);
  // 28 days from 23 October to 19 November: wf_a costs 1,000 a day on luna, wf_b 7,000 on
  // weekdays only on mini. Then 400 for wf_a this morning, the 20th.
  await ledger(`
    SELECT 'ws_default', 'wf_a', 'run_a' || n, 1, 1, 1, 'triage', 'luna', 'luna', 1, 1, 1000,
           'provider', timestamptz '2026-10-23T12:00:00Z' + n * interval '1 day'
    FROM generate_series(0, 27) n`);
  await ledger(`
    SELECT 'ws_default', 'wf_b', 'run_b' || n, 1, 1, 1, 'triage', 'mini', 'mini', 1, 1, 7000,
           'provider', d
    FROM generate_series(0, 27) n,
         LATERAL (SELECT timestamptz '2026-10-23T23:59:59.999999Z' + n * interval '1 day' AS d) x
    WHERE extract(isodow FROM d AT TIME ZONE 'UTC') < 6`);
  await ledger(`VALUES
    ('ws_default', 'wf_a', 'run_today', 1, 1, 1, 'triage', 'luna', 'luna', 1, 1, 400, 'provider',
     timestamptz '2026-11-20T08:00:00Z'),
    -- After as_of, and another workspace's: never counted.
    ('ws_default', 'wf_a', 'run_later', 1, 1, 1, 'triage', 'luna', 'luna', 1, 1, 99999,
     'provider', timestamptz '2026-11-20T11:00:00Z'),
    ('ws_other', 'wf_a', 'run_x', 1, 1, 1, 'triage', 'luna', 'luna', 1, 1, 99999, 'provider',
     timestamptz '2026-11-10T00:00:00Z')`);
  await prod.tdb.pool.query(
    `INSERT INTO ai_budgets (workspace_id, scope, workflow_id, limit_micros) VALUES
       ('ws_default', 'workspace', '', 1000000000),
       ('ws_default', 'workflow', 'wf_a', 25000),
       ('ws_default', 'workflow', 'wf_b', 50000),
       ('ws_default', 'workflow', 'wf_quiet', 10),
       ('ws_default', 'run', '', 5000),
       ('ws_other', 'workflow', 'wf_a', 1)`,
  );
});
afterAll(async () => {
  await Promise.all([prod.close(), off.close(), graded.close()]);
});

const get = (h: ApiHarness, query: string) =>
  h.app.inject({ method: 'GET', url: `/stats/ai-spend/forecast?${query}`, headers: AUTH });

describe('AI spend forecast (REQ-429)', () => {
  it('REQ-429: projects the month per workspace, workflow and model, and dates each budget', async () => {
    const res = await get(prod, 'asOf=2026-11-20T10:00:00Z');
    expect(res.statusCode, res.body).toBe(200);
    const body = AiSpendForecast.parse(res.json());
    expect(body).toMatchObject({
      as_of: '2026-11-20T10:00:00.000Z',
      month_start: '2026-11-01',
      month_end: '2026-11-30',
      history_days: 28,
    });
    // wf_a: 19 days at 1,000 and 400 today, heading for 30 days at 1,000. wf_b: 14 weekdays so
    // far at 7,000, then today and 6 more weekdays, never a weekend.
    expect(
      body.workflows.map((w) => [w.workflow_id, w.month_to_date_micros, w.projected_micros]),
    ).toEqual([
      ['wf_b', '98000', '147000'],
      ['wf_a', '19400', '30000'],
    ]);
    expect(body.models.map((m) => [m.model, m.projected_micros])).toEqual([
      ['mini', '147000'],
      ['luna', '30000'],
    ]);
    expect(body.total.month_to_date_micros).toBe('117400');
    expect(body.total.projected_micros).toBe('177000');
    const low = BigInt(body.total.low_micros ?? '0');
    const high = BigInt(body.total.high_micros ?? '0');
    expect(low < 177000n && low >= 117400n).toBe(true);
    expect(high - 177000n).toBe(177000n - low);
    // A flat series has no spread.
    expect(body.workflows[1]).toMatchObject({ low_micros: '30000', high_micros: '30000' });
    expect(body.budgets).toEqual([
      {
        scope: 'workspace',
        workflow_id: '',
        limit_micros: '1000000000',
        spent_micros: '117400',
        status: 'within',
        hit_on: null,
      },
      {
        scope: 'workflow',
        workflow_id: 'wf_a',
        limit_micros: '25000',
        spent_micros: '19400',
        status: 'will_hit',
        hit_on: '2026-11-25',
      },
      {
        scope: 'workflow',
        workflow_id: 'wf_b',
        limit_micros: '50000',
        spent_micros: '98000',
        status: 'hit',
        hit_on: '2026-11-11',
      },
      // A budgeted workflow with no spend is projected at nothing.
      {
        scope: 'workflow',
        workflow_id: 'wf_quiet',
        limit_micros: '10',
        spent_micros: '0',
        status: 'within',
        hit_on: null,
      },
    ]);
  });

  it('REQ-429: says "not enough history" under 7 days and still gives month to date', async () => {
    const body = AiSpendForecast.parse((await get(prod, 'asOf=2026-10-25T00:00:00Z')).json());
    expect(body.history_days).toBe(2);
    expect(body.total).toEqual({
      month_to_date_micros: '9000',
      projected_micros: null,
      low_micros: null,
      high_micros: null,
    });
    expect(body.budgets.find((b) => b.workflow_id === 'wf_b')).toMatchObject({
      spent_micros: '7000',
      status: 'not_enough_history',
      hit_on: null,
    });
  });

  it('REQ-429: a month with no ledger yet answers zeros and no history', async () => {
    const body = AiSpendForecast.parse((await get(prod, 'asOf=2025-06-15T00:00:00Z')).json());
    expect(body.history_days).toBe(0);
    expect(body.total.month_to_date_micros).toBe('0');
    expect(body.workflows).toEqual([]);
    expect(body.models).toEqual([]);
  });

  it('REQ-429: refuses an as-of after now, before 1970 and a malformed one', async () => {
    // Before 1970 the month and lookback dates would leave what Date.UTC maps faithfully.
    for (const query of [
      'asOf=2999-01-01T00:00:00Z',
      'asOf=yesterday',
      'asOf=1969-12-31T23:59:59Z',
      'asOf=0050-03-15T00:00:00Z',
    ]) {
      const res = await get(prod, query);
      expect(res.statusCode, query).toBe(400);
      expect(ErrorBody.parse(res.json()).error.code).toBe('invalid_request');
    }
    expect((await get(prod, '')).statusCode).toBe(200);
  });

  it('REQ-429: with the ledger flag off, and always under graded, the route is absent', async () => {
    expect((await get(off, '')).statusCode).toBe(404);
    expect((await get(graded, '')).statusCode).toBe(404);
  });
});
