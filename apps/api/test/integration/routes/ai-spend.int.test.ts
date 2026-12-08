import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AiSpend, AiSpendBreakdown, ErrorBody } from '@relay/contract';
import { AUTH, startApi, type ApiHarness } from '../../support/api-harness.js';

// REQ-281 part two, D-1351: GET /stats/ai-spend sums the cost ledger over a window at three
// levels from one snapshot: the total, per workflow and per run.

let prod: ApiHarness;
let off: ApiHarness;
let graded: ApiHarness;
beforeAll(async () => {
  [prod, off, graded] = await Promise.all([
    startApi({ env: { RELAY_PROFILE: 'production', RELAY_COST_LEDGER: 'true' } }),
    startApi({ env: { RELAY_PROFILE: 'production' } }),
    startApi(),
  ]);
  // Rows are written as the owner: only workers insert them in production.
  const rows: [string, string, string, number, number, number, string | null, string, string][] = [
    // workspace, workflow, run, call, prompt, completion, cost, source, created_at
    ['ws_default', 'wf_a', 'run_a1', 1, 100, 10, '500', 'price_table', '2026-11-10T10:00:00Z'],
    ['ws_default', 'wf_a', 'run_a1', 2, 120, 12, '700', 'price_table', '2026-11-10T10:00:01Z'],
    [
      'ws_default',
      'wf_a',
      'run_a2',
      1,
      50,
      5,
      '9007199254740993',
      'provider',
      '2026-11-11T00:00:00Z',
    ],
    ['ws_default', 'wf_b', 'run_b1', 1, 10, 1, null, 'unpriced', '2026-11-12T00:00:00Z'],
    ['ws_default', 'wf_b', 'run_b2', 1, 20, 2, '30', 'provider', '2026-11-12T00:00:00Z'],
    // Outside the window, and another workspace's: never counted.
    ['ws_default', 'wf_a', 'run_a3', 1, 999, 999, '999', 'provider', '2026-10-01T00:00:00Z'],
    ['ws_other', 'wf_x', 'run_x1', 1, 999, 999, '999', 'provider', '2026-11-10T00:00:00Z'],
  ];
  for (const [ws, wf, run, call, p, c, cost, source, at] of rows) {
    await prod.tdb.pool.query(
      `INSERT INTO ai_cost_ledger (workspace_id, workflow_id, run_id, step_seq, attempt, call_no,
         node_id, model_requested, model_returned, prompt_tokens, completion_tokens, cost_micros,
         cost_source, price_id, created_at)
       VALUES ($1, $2, $3, 1, 1, $4, 'ai', 'm', 'm', $5, $6, $7, $8,
         CASE WHEN $8 = 'price_table' THEN (SELECT min(id) FROM ai_prices) END, $9)`,
      [ws, wf, run, call, p, c, cost, source, at],
    );
  }
});
afterAll(async () => {
  await Promise.all([prod.close(), off.close(), graded.close()]);
});

const WINDOW = 'from=2026-11-01T00:00:00Z&to=2026-12-01T00:00:00Z';
const get = (h: ApiHarness, query: string) =>
  h.app.inject({ method: 'GET', url: `/stats/ai-spend?${query}`, headers: AUTH });

describe('AI spend (REQ-281)', () => {
  it('REQ-281: sums the window at three levels, the dearest first, and each level adds up to the one above', async () => {
    const res = await get(prod, WINDOW);
    expect(res.statusCode, res.body).toBe(200);
    const body = AiSpend.parse(res.json());
    expect(body.total).toEqual({
      calls: 5,
      prompt_tokens: 300,
      completion_tokens: 30,
      // Past 2^53: digits, not a number that would round.
      cost_micros: '9007199254742223',
      unpriced_calls: 1,
      cache_hits: 0,
    });
    expect(body.workflows.map((w) => [w.workflow_id, w.calls, w.cost_micros])).toEqual([
      ['wf_a', 3, '9007199254742193'],
      ['wf_b', 2, '30'],
    ]);
    expect(
      body.runs.map((r) => [r.run_id, r.workflow_id, r.cost_micros, r.unpriced_calls]),
    ).toEqual([
      ['run_a2', 'wf_a', '9007199254740993', 0],
      ['run_a1', 'wf_a', '1200', 0],
      ['run_b2', 'wf_b', '30', 0],
      ['run_b1', 'wf_b', '0', 1],
    ]);
    const sum = (xs: readonly { cost_micros: string }[]) =>
      xs.reduce((n, x) => n + BigInt(x.cost_micros), 0n).toString();
    expect(sum(body.workflows)).toBe(body.total.cost_micros);
    for (const w of body.workflows) {
      expect(sum(body.runs.filter((r) => r.workflow_id === w.workflow_id))).toBe(w.cost_micros);
    }
  });

  it('REQ-422: counts the calls the gateway answered from its cache, at every level and in the breakdown', async () => {
    for (const [run, call, hit] of [
      ['run_c1', 1, true],
      ['run_c1', 2, false],
      ['run_c2', 1, true],
    ] as const) {
      await prod.tdb.pool.query(
        `INSERT INTO ai_cost_ledger (workspace_id, workflow_id, run_id, step_seq, attempt, call_no,
           node_id, model_requested, model_returned, prompt_tokens, completion_tokens, cost_micros,
           cost_source, cache_hit, created_at)
         VALUES ('ws_default', 'wf_c', $1, 1, 1, $2, 'ai', 'm', 'm', 10, 1, '0', 'provider', $3,
           '2026-08-10T00:00:00Z')`,
        [run, call, hit],
      );
    }
    // A window of its own, apart from the other tests' rows.
    const window = 'from=2026-08-01T00:00:00Z&to=2026-08-30T00:00:00Z';
    const body = AiSpend.parse((await get(prod, window)).json());
    expect(body.total).toMatchObject({ calls: 3, cache_hits: 2 });
    expect(body.workflows.map((w) => [w.workflow_id, w.cache_hits])).toEqual([['wf_c', 2]]);
    expect(body.runs.map((r) => [r.run_id, r.cache_hits]).sort()).toEqual([
      ['run_c1', 1],
      ['run_c2', 1],
    ]);
    const split = AiSpendBreakdown.parse(
      (
        await prod.app.inject({
          method: 'GET',
          url: `/stats/ai-spend/breakdown?${window}`,
          headers: AUTH,
        })
      ).json(),
    );
    expect(split.total.cache_hits).toBe(2);
    expect(split.models.map((m) => [m.model, m.cache_hits])).toEqual([['m', 2]]);
    expect(split.nodes.map((n) => n.cache_hits)).toEqual([2]);
    expect(split.days.map((d) => [d.day, d.cache_hits])).toEqual([['2026-08-10', 2]]);
  });

  it('REQ-281: narrows to one workflow or one run', async () => {
    const wf = AiSpend.parse((await get(prod, `${WINDOW}&workflowId=wf_b`)).json());
    expect(wf.total).toMatchObject({ calls: 2, cost_micros: '30', unpriced_calls: 1 });
    expect(wf.workflows.map((w) => w.workflow_id)).toEqual(['wf_b']);
    const run = AiSpend.parse((await get(prod, `${WINDOW}&runId=run_a1`)).json());
    expect(run.total).toMatchObject({ calls: 2, prompt_tokens: 220, cost_micros: '1200' });
    expect(run.runs.map((r) => r.run_id)).toEqual(['run_a1']);
  });

  it('REQ-281: an empty window answers zeros, not an error', async () => {
    const res = await get(prod, 'from=2025-01-01T00:00:00Z&to=2025-01-02T00:00:00Z');
    expect(AiSpend.parse(res.json())).toEqual({
      from: '2025-01-01T00:00:00Z',
      to: '2025-01-02T00:00:00Z',
      total: {
        calls: 0,
        prompt_tokens: 0,
        completion_tokens: 0,
        cost_micros: '0',
        unpriced_calls: 0,
        cache_hits: 0,
      },
      workflows: [],
      runs: [],
    });
  });

  it('REQ-281: lists the dearest 100 runs while the total still counts every one', async () => {
    // 101 runs of one workflow in a window of their own, run n costing n micro-dollars.
    await prod.tdb.pool.query(
      `INSERT INTO ai_cost_ledger (workspace_id, workflow_id, run_id, step_seq, attempt, call_no,
         node_id, model_requested, model_returned, prompt_tokens, completion_tokens, cost_micros,
         cost_source, created_at)
       SELECT 'ws_default', 'wf_many', 'run_many_' || lpad(n::text, 3, '0'), 1, 1, 1, 'ai', 'm',
              'm', 1, 1, n, 'provider', '2026-09-10T00:00:00Z'
       FROM generate_series(1, 101) n`,
    );
    const res = await get(prod, 'from=2026-09-01T00:00:00Z&to=2026-09-30T00:00:00Z');
    const body = AiSpend.parse(res.json());
    expect(body.total).toMatchObject({ calls: 101, cost_micros: String((101 * 102) / 2) });
    expect(body.workflows).toEqual([expect.objectContaining({ calls: 101 })]);
    expect(body.runs).toHaveLength(100);
    expect(body.runs[0]?.run_id).toBe('run_many_101');
    // The cheapest is the one left out.
    expect(body.runs.at(-1)?.run_id).toBe('run_many_002');
  });

  it('REQ-281: refuses a window over 31 days, a to not after from, and a malformed run id', async () => {
    for (const query of [
      'from=2026-10-01T00:00:00Z&to=2026-12-01T00:00:00Z',
      'from=2026-11-02T00:00:00Z&to=2026-11-01T00:00:00Z',
      `${WINDOW}&runId=not-a-run`,
    ]) {
      const res = await get(prod, query);
      expect(res.statusCode, query).toBe(400);
      expect(ErrorBody.parse(res.json()).error.code).toBe('invalid_request');
    }
  });

  it('REQ-281: with the flag off, and always under graded, the route is absent', async () => {
    expect((await get(off, WINDOW)).statusCode).toBe(404);
    expect((await get(graded, WINDOW)).statusCode).toBe(404);
    const doc = JSON.stringify(
      (await graded.app.inject({ method: 'GET', url: '/docs/json' })).json(),
    );
    expect(doc).not.toContain('ai-spend');
  });
});
