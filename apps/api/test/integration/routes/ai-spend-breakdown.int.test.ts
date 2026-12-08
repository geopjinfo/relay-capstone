import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AiSpendBreakdown, ErrorBody } from '@relay/contract';
import { AUTH, startApi, type ApiHarness } from '../../support/api-harness.js';

// REQ-418 part three, D-1382: GET /stats/ai-spend/breakdown splits the cost ledger's window by
// the answering model, by step and by UTC day, from one snapshot.

let prod: ApiHarness;
let off: ApiHarness;
let graded: ApiHarness;

type Row = [
  string,
  string,
  string,
  number,
  string,
  string,
  number,
  number,
  string | null,
  string,
  string,
];

const insert = async (rows: readonly Row[]): Promise<void> => {
  for (const [ws, wf, run, step, node, model, p, c, cost, source, at] of rows) {
    // Rows are written as the owner: only workers insert them in production.
    await prod.tdb.pool.query(
      `INSERT INTO ai_cost_ledger (workspace_id, workflow_id, run_id, step_seq, attempt, call_no,
         node_id, model_requested, model_returned, prompt_tokens, completion_tokens, cost_micros,
         cost_source, created_at)
       VALUES ($1, $2, $3, $4, 1, 1, $5, 'asked', $6, $7, $8, $9, $10, $11)`,
      [ws, wf, run, step, node, model, p, c, cost, source, at],
    );
  }
};

beforeAll(async () => {
  [prod, off, graded] = await Promise.all([
    startApi({ env: { RELAY_PROFILE: 'production', RELAY_COST_LEDGER: 'true' } }),
    startApi({ env: { RELAY_PROFILE: 'production' } }),
    startApi(),
  ]);
  await insert([
    // workspace, workflow, run, step, node, model, prompt, completion, cost, source, created_at
    [
      'ws_default',
      'wf_a',
      'run_a1',
      1,
      'triage',
      'luna',
      100,
      10,
      '500',
      'provider',
      '2026-11-10T10:00:00Z',
    ],
    [
      'ws_default',
      'wf_a',
      'run_a1',
      2,
      'reply',
      'luna',
      120,
      12,
      '700',
      'provider',
      '2026-11-10T23:59:59.999999Z',
    ],
    [
      'ws_default',
      'wf_a',
      'run_a2',
      1,
      'triage',
      'mini',
      50,
      5,
      '9007199254740993',
      'provider',
      '2026-11-11T00:00:00Z',
    ],
    [
      'ws_default',
      'wf_b',
      'run_b1',
      1,
      'triage',
      'mini',
      10,
      1,
      null,
      'unpriced',
      '2026-11-12T00:00:00Z',
    ],
    [
      'ws_default',
      'wf_b',
      'run_b2',
      1,
      'triage',
      'luna',
      20,
      2,
      '30',
      'provider',
      '2026-11-12T08:00:00Z',
    ],
    // Outside the window, and another workspace's: never counted.
    [
      'ws_default',
      'wf_a',
      'run_a3',
      1,
      'triage',
      'luna',
      999,
      999,
      '999',
      'provider',
      '2026-10-01T00:00:00Z',
    ],
    [
      'ws_other',
      'wf_x',
      'run_x1',
      1,
      'triage',
      'luna',
      999,
      999,
      '999',
      'provider',
      '2026-11-10T00:00:00Z',
    ],
  ]);
});
afterAll(async () => {
  await Promise.all([prod.close(), off.close(), graded.close()]);
});

const WINDOW = 'from=2026-11-01T00:00:00Z&to=2026-12-01T00:00:00Z';
const get = (h: ApiHarness, query: string) =>
  h.app.inject({ method: 'GET', url: `/stats/ai-spend/breakdown?${query}`, headers: AUTH });
const sum = (xs: readonly { cost_micros: string }[]) =>
  xs.reduce((n, x) => n + BigInt(x.cost_micros), 0n).toString();

describe('AI spend breakdown (REQ-418)', () => {
  it('REQ-418: splits the window by model, by step and by UTC day, each adding up to the total', async () => {
    const res = await get(prod, WINDOW);
    expect(res.statusCode, res.body).toBe(200);
    const body = AiSpendBreakdown.parse(res.json());
    expect(body.total).toEqual({
      calls: 5,
      prompt_tokens: 300,
      completion_tokens: 30,
      cost_micros: '9007199254742223',
      unpriced_calls: 1,
      cache_hits: 0,
    });
    // By the model that answered, never the one asked for; the dearest first.
    expect(body.models.map((m) => [m.model, m.calls, m.cost_micros, m.unpriced_calls])).toEqual([
      ['mini', 2, '9007199254740993', 1],
      ['luna', 3, '1230', 0],
    ]);
    expect(body.nodes.map((n) => [n.workflow_id, n.node_id, n.calls, n.cost_micros])).toEqual([
      ['wf_a', 'triage', 2, '9007199254741493'],
      ['wf_a', 'reply', 1, '700'],
      ['wf_b', 'triage', 2, '30'],
    ]);
    // UTC days, oldest first: the last microsecond of the 10th stays on the 10th.
    expect(body.days.map((d) => [d.day, d.calls, d.cost_micros])).toEqual([
      ['2026-11-10', 2, '1200'],
      ['2026-11-11', 1, '9007199254740993'],
      ['2026-11-12', 2, '30'],
    ]);
    for (const split of [body.models, body.nodes, body.days]) {
      expect(sum(split)).toBe(body.total.cost_micros);
      for (const key of [
        'calls',
        'prompt_tokens',
        'completion_tokens',
        'unpriced_calls',
      ] as const) {
        expect(
          split.reduce((n, x) => n + x[key], 0),
          key,
        ).toBe(body.total[key]);
      }
    }
  });

  it('REQ-418: narrows to one workflow or one run', async () => {
    const wf = AiSpendBreakdown.parse((await get(prod, `${WINDOW}&workflowId=wf_b`)).json());
    expect(wf.total).toMatchObject({ calls: 2, cost_micros: '30', unpriced_calls: 1 });
    expect(wf.nodes.map((n) => [n.workflow_id, n.node_id])).toEqual([['wf_b', 'triage']]);
    const run = AiSpendBreakdown.parse((await get(prod, `${WINDOW}&runId=run_a1`)).json());
    expect(run.total).toMatchObject({ calls: 2, cost_micros: '1200' });
    expect(run.nodes.map((n) => n.node_id)).toEqual(['reply', 'triage']);
    expect(run.days.map((d) => d.day)).toEqual(['2026-11-10']);
  });

  it('REQ-418: an empty window answers zeros and empty splits', async () => {
    const res = await get(prod, 'from=2025-01-01T00:00:00Z&to=2025-01-02T00:00:00Z');
    expect(AiSpendBreakdown.parse(res.json())).toEqual({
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
      models: [],
      nodes: [],
      days: [],
    });
  });

  it('REQ-418: lists the dearest 100 steps while the total and the days count every call', async () => {
    // 101 steps of one run in a window of their own, step n costing n micro-dollars.
    await prod.tdb.pool.query(
      `INSERT INTO ai_cost_ledger (workspace_id, workflow_id, run_id, step_seq, attempt, call_no,
         node_id, model_requested, model_returned, prompt_tokens, completion_tokens, cost_micros,
         cost_source, created_at)
       SELECT 'ws_default', 'wf_many', 'run_many', n, 1, 1, 'n' || lpad(n::text, 3, '0'), 'm', 'm',
              1, 1, n, 'provider', '2026-09-10T00:00:00Z'
       FROM generate_series(1, 101) n`,
    );
    const body = AiSpendBreakdown.parse(
      (await get(prod, 'from=2026-09-01T00:00:00Z&to=2026-09-30T00:00:00Z')).json(),
    );
    expect(body.total).toMatchObject({ calls: 101, cost_micros: String((101 * 102) / 2) });
    expect(body.nodes).toHaveLength(100);
    expect(body.nodes[0]?.node_id).toBe('n101');
    expect(body.nodes.at(-1)?.node_id).toBe('n002');
    expect(body.days).toEqual([expect.objectContaining({ day: '2026-09-10', calls: 101 })]);
    expect(body.models).toEqual([expect.objectContaining({ model: 'm', calls: 101 })]);
  });

  it('REQ-418: refuses a window over 31 days, a to not after from, and a malformed run id', async () => {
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

  it('REQ-418: with the flag off, and always under graded, the route is absent', async () => {
    expect((await get(off, WINDOW)).statusCode).toBe(404);
    expect((await get(graded, WINDOW)).statusCode).toBe(404);
    const doc = JSON.stringify(
      (await graded.app.inject({ method: 'GET', url: '/docs/json' })).json(),
    );
    expect(doc).not.toContain('ai-spend');
  });
});
