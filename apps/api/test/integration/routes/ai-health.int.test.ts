import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { AiHealth } from '@relay/contract';
import { createWorkflowRepository, DEFAULT_ORG_ID, DEFAULT_SCOPE } from '@relay/db';
import { parseDefinition } from '@relay/engine';
import { AUTH, startApi, type ApiHarness } from '../../support/api-harness.js';

// REQ-376, D-1811: per ai node pass, repair and failure counts, enum spread and token percentiles
// over a workflow's newest runs.

const WF = 'wf_support_triage';

const call = (n: 1 | 2) => ({
  kind: 'ai_call',
  call: n,
  prompt_version: 'v1',
  model_requested: 'mock',
  model_returned: 'mock',
  messages: [],
  raw_text: '{}',
  validation_errors: n === 1 ? [] : ['category: must be equal to one of the allowed values'],
  tokens: { prompt: 10, completion: 5 },
  finish_reason: 'stop',
});

interface StepRow {
  readonly node: string;
  readonly status: 'succeeded' | 'failed' | 'dispatching';
  readonly calls?: readonly (1 | 2)[];
  readonly output?: unknown;
  readonly code?: string;
  readonly tokens?: readonly [number, number];
  readonly type?: string;
}

describe('ai step health (production)', () => {
  let h: ApiHarness;
  let seq = 0;

  async function run(steps: readonly StepRow[], ageMs = 60_000, workflowId = WF): Promise<string> {
    seq += 1;
    const id = `run_aih_${String(seq).padStart(4, '0')}`;
    await h.tdb.pool.query(
      `INSERT INTO runs (id, workflow_id, definition_snapshot, trigger_type, status, created_at, finished_at)
       VALUES ($1, $2, '{}'::jsonb, 'manual', 'succeeded', now() - $3 * interval '1 millisecond', now())`,
      [id, workflowId, ageMs],
    );
    for (const [i, s] of steps.entries()) {
      await h.tdb.pool.query(
        `INSERT INTO steps (run_id, step_seq, node_id, node_type, status, output, error, attempts,
                            tokens_prompt, tokens_completion, idempotency_key)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
        [
          id,
          i + 1,
          s.node,
          s.type ?? 'ai',
          s.status,
          s.output === undefined ? null : JSON.stringify(s.output),
          s.code === undefined ? null : JSON.stringify({ code: s.code, message: 'x' }),
          JSON.stringify((s.calls ?? []).map(call)),
          s.tokens?.[0] ?? null,
          s.tokens?.[1] ?? null,
          s.status === 'dispatching' ? `${id}:${String(i + 1)}` : null,
        ],
      );
    }
    return id;
  }

  const health = async (path = `/workflows/${WF}/ai-health`) => {
    const res = await h.app.inject({ method: 'GET', url: path, headers: AUTH });
    expect(res.statusCode, res.body).toBe(200);
    return AiHealth.parse(JSON.parse(res.body));
  };

  beforeAll(async () => {
    h = await startApi({ env: { RELAY_PROFILE: 'production' } });
    await h.seed();
  });
  beforeEach(async () => {
    await h.tdb.pool.query(`DELETE FROM runs WHERE id LIKE 'run_aih_%'`);
  });
  afterAll(async () => {
    await h.close();
  });

  it('REQ-376: counts passes, repairs and failures per ai node, with enum spread and tokens', async () => {
    const out = (category: unknown, priority: unknown) => ({ category, priority, summary: 's' });
    await run([
      {
        node: 'classify',
        status: 'succeeded',
        calls: [1],
        output: out('refund_request', 'high'),
        tokens: [100, 20],
      },
      { node: 'notify_support', status: 'succeeded', type: 'notify' },
    ]);
    await run([
      {
        node: 'classify',
        status: 'succeeded',
        calls: [1, 2],
        output: out('question', 'low'),
        tokens: [200, 40],
      },
    ]);
    await run([
      { node: 'classify', status: 'succeeded', calls: [1], output: out('question', 'urgent') },
    ]);
    await run([
      {
        node: 'classify',
        status: 'failed',
        calls: [1, 2],
        code: 'ai_output_invalid',
        tokens: [300, 60],
      },
    ]);
    await run([{ node: 'classify', status: 'failed', code: 'upstream_timeout' }]);
    // An open step hasn't ended, and a node the definition no longer has keeps its row.
    await run([{ node: 'classify', status: 'dispatching', calls: [1] }]);
    await run([
      { node: 'old_classify', status: 'succeeded', calls: [1], output: { category: 'question' } },
    ]);
    await run([]);

    const r = await health();
    expect(r).toMatchObject({ workflow_id: WF, version: 1, days: 7, runs_read: 8, capped: false });
    expect(r.nodes.map((n) => n.node_id)).toEqual(['classify', 'old_classify']);
    expect(r.nodes[0]).toEqual({
      node_id: 'classify',
      in_definition: true,
      steps: 5,
      passed: 2,
      repaired: 1,
      schema_failed: 1,
      other_failed: 1,
      tokens: { p50: 240, p95: 360 },
      drift: null,
      enums: [
        {
          field: 'category',
          values: [
            { value: '"refund_request"', count: 1 },
            { value: '"complaint"', count: 0 },
            { value: '"question"', count: 2 },
          ],
          other: 0,
        },
        {
          field: 'priority',
          values: [
            { value: '"low"', count: 1 },
            { value: '"medium"', count: 0 },
            { value: '"high"', count: 1 },
          ],
          other: 1,
        },
      ],
    });
    expect(r.nodes[1]).toEqual({
      node_id: 'old_classify',
      in_definition: false,
      steps: 1,
      passed: 1,
      repaired: 0,
      schema_failed: 0,
      other_failed: 0,
      tokens: null,
      enums: [],
      drift: null,
    });
  });

  it('REQ-376: reads only runs created in the window and this workflow', async () => {
    const ok = { node: 'classify', status: 'succeeded', calls: [1], output: {} } as const;
    await run([ok], 2 * 86_400_000);
    await run([ok], 60_000);
    await run([ok], 60_000, 'wf_expense_approval');
    const week = await health();
    expect([week.runs_read, week.nodes[0]?.steps]).toEqual([2, 2]);
    const day = await health(`/workflows/${WF}/ai-health?days=1`);
    expect(day).toMatchObject({ days: 1, runs_read: 1 });
    expect(day.nodes[0]?.passed).toBe(1);
    expect(Date.parse(day.since) - Date.parse(week.since)).toBeGreaterThan(6 * 86_400_000 - 60_000);
  });

  it('REQ-376: reads at most the newest 1,000 runs and says it was capped', async () => {
    await h.tdb.pool.query(
      `INSERT INTO runs (id, workflow_id, definition_snapshot, trigger_type, status, created_at, finished_at)
       SELECT 'run_aih_c' || lpad(g::text, 4, '0'), $1, '{}'::jsonb, 'manual', 'succeeded',
              now() - g * interval '1 second', now()
       FROM generate_series(1, 1001) g`,
      [WF],
    );
    // The oldest run is the one left out, so its failure isn't counted.
    await h.tdb.pool.query(
      `INSERT INTO steps (run_id, step_seq, node_id, node_type, status, error)
       VALUES ('run_aih_c1001', 1, 'classify', 'ai', 'failed', '{"code":"upstream_timeout"}'),
              ('run_aih_c0001', 1, 'classify', 'ai', 'succeeded', NULL)`,
    );
    const r = await health();
    expect(r).toMatchObject({ runs_read: 1000, capped: true });
    expect(r.nodes[0]).toMatchObject({ steps: 1, passed: 1, other_failed: 0 });
  });

  it("REQ-376: a never-published workflow reads its draft, and another workspace's workflow is 404", async () => {
    const draft = (id: string) => {
      const parsed = parseDefinition({
        id,
        name: 'Draft',
        trigger: { type: 'manual' },
        limits: { max_steps: 5 },
        entry: 'pick',
        nodes: [
          {
            id: 'pick',
            type: 'ai',
            params: {
              prompt: 'p',
              output_schema: {
                type: 'object',
                properties: { level: { type: 'string', enum: ['a', 'b'] } },
              },
            },
          },
        ],
      });
      if (!parsed.ok) throw new Error('bad seed');
      return parsed.definition;
    };
    await createWorkflowRepository(h.db, DEFAULT_SCOPE).create(draft('wf_aih_draft'));
    // A step whose attempts aren't a list still counts, as a first-call pass.
    await h.tdb.pool.query(
      `INSERT INTO runs (id, workflow_id, definition_snapshot, trigger_type, status, created_at, finished_at)
       VALUES ('run_aih_d1', 'wf_aih_draft', '{}'::jsonb, 'manual', 'succeeded', now(), now())`,
    );
    await h.tdb.pool.query(
      `INSERT INTO steps (run_id, step_seq, node_id, node_type, status, output, attempts)
       VALUES ('run_aih_d1', 1, 'pick', 'ai', 'succeeded', '{"level":"b"}', '{"kind":"ai_call"}')`,
    );
    const r = await health('/workflows/wf_aih_draft/ai-health');
    expect(r).toMatchObject({ version: null, runs_read: 1 });
    expect(r.nodes[0]).toMatchObject({
      node_id: 'pick',
      passed: 1,
      repaired: 0,
      enums: [
        {
          field: 'level',
          values: [
            { value: '"a"', count: 0 },
            { value: '"b"', count: 1 },
          ],
          other: 0,
        },
      ],
    });

    await h.tdb.pool.query(
      `INSERT INTO workspaces (id, org_id, name) VALUES ('ws_aih_other', $1, 'Other')`,
      [DEFAULT_ORG_ID],
    );
    await createWorkflowRepository(h.db, { workspaceId: 'ws_aih_other' }).create(
      draft('wf_aih_elsewhere'),
    );
    const res = await h.app.inject({
      method: 'GET',
      url: '/workflows/wf_aih_elsewhere/ai-health',
      headers: AUTH,
    });
    expect(res.statusCode, res.body).toBe(404);
  });

  it('REQ-376: refuses an unknown workflow and a window outside 1 to 31 days', async () => {
    for (const [url, status] of [
      ['/workflows/wf_nope/ai-health', 404],
      [`/workflows/${WF}/ai-health?days=0`, 400],
      [`/workflows/${WF}/ai-health?days=32`, 400],
      [`/workflows/${WF}/ai-health?since=x`, 400],
    ] as const) {
      const res = await h.app.inject({ method: 'GET', url, headers: AUTH });
      expect(res.statusCode, url).toBe(status);
    }
  });
});

describe('ai step health (graded)', () => {
  it('REQ-376: the graded profile has no such route', async () => {
    const h = await startApi({});
    try {
      await h.seed();
      const res = await h.app.inject({
        method: 'GET',
        url: `/workflows/${WF}/ai-health`,
        headers: AUTH,
      });
      expect(res.statusCode).toBe(404);
    } finally {
      await h.close();
    }
  });
});
