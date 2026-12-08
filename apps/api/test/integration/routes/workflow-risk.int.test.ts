import { sql } from 'kysely';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { SecurityPostureResponse, WorkflowRisk } from '@relay/contract';
import { createWorkflowRepository, DEFAULT_SCOPE, DEFAULT_WORKSPACE_ID } from '@relay/db';
import { parseDefinition } from '@relay/engine';
import { AUTH, startApi, type ApiHarness } from '../../support/api-harness.js';

// REQ-601, D-1576: a workflow version's risk by the fixed rubric, and the list on the security page.

const riskOf = async (h: ApiHarness, path: string) => {
  const res = await h.app.inject({ method: 'GET', url: path, headers: AUTH });
  expect(res.statusCode, res.body).toBe(200);
  return WorkflowRisk.parse(JSON.parse(res.body));
};

describe('workflow risk (production)', () => {
  let h: ApiHarness;
  beforeAll(async () => {
    h = await startApi({
      env: { RELAY_PROFILE: 'production', RELAY_COST_LEDGER: 'true', RELAY_AI_BUDGETS: 'true' },
    });
    await h.seed();
  });
  afterAll(async () => {
    await h.close();
  });

  it('REQ-601: the serving version scores by the rubric with its reasons', async () => {
    const r = await riskOf(h, '/workflows/wf_support_triage/risk');
    expect(r).toMatchObject({
      workflow_id: 'wf_support_triage',
      version: 1,
      level: 'medium',
      score: 5,
    });
    expect(r.reasons.map((x) => [x.touch, x.node_id, x.points, x.guards])).toEqual([
      ['ai_untrusted', 'classify', 2, []],
      ['money', 'issue_refund', 1, ['approval', 'idempotency']],
      ['message', 'notify_customer', 0, ['approval']],
      ['message', 'notify_support', 1, []],
      ['ai_spend', null, 1, []],
    ]);
    expect(await riskOf(h, '/workflows/wf_support_triage/risk?version=1')).toEqual(r);
    // The stored draft, as a live-edit publish dialog asks for it.
    expect(await riskOf(h, '/workflows/wf_support_triage/risk?draft=true')).toEqual({
      ...r,
      version: null,
    });
  });

  it('REQ-601: an AI budget for the workspace or the workflow removes the spend item', async () => {
    await sql`INSERT INTO ai_budgets (workspace_id, scope, workflow_id, limit_micros)
              VALUES (${DEFAULT_WORKSPACE_ID}, 'workflow', 'wf_support_triage', 1000000)`.execute(
      h.db,
    );
    try {
      const r = await riskOf(h, '/workflows/wf_support_triage/risk');
      expect(r.score).toBe(4);
      expect(r.reasons.map((x) => x.touch)).not.toContain('ai_spend');
    } finally {
      await sql`DELETE FROM ai_budgets WHERE workflow_id = 'wf_support_triage'`.execute(h.db);
    }
  });

  it('REQ-601: a never-published workflow scores its draft; unknown ids and versions are 404, bad versions 400', async () => {
    const parsed = parseDefinition({
      id: 'wf_risk_draft',
      name: 'Draft',
      trigger: { type: 'manual' },
      limits: { max_steps: 5 },
      entry: 'say',
      nodes: [
        {
          id: 'say',
          type: 'notify',
          params: { channel: 'email', to: 'a@example.com', message: 'hi' },
        },
      ],
    });
    if (!parsed.ok) throw new Error('bad seed');
    await createWorkflowRepository(h.db, DEFAULT_SCOPE).create(parsed.definition);
    expect(await riskOf(h, '/workflows/wf_risk_draft/risk')).toMatchObject({
      version: null,
      level: 'low',
      score: 1,
    });
    for (const [path, status] of [
      ['/workflows/wf_nope/risk', 404],
      ['/workflows/wf_support_triage/risk?version=99', 404],
      ['/workflows/wf_support_triage/risk?version=0', 400],
      ['/workflows/wf_support_triage/risk?version=x', 400],
      ['/workflows/wf_support_triage/risk?version=1&draft=true', 400],
    ] as const) {
      const res = await h.app.inject({ method: 'GET', url: path, headers: AUTH });
      expect(res.statusCode, path).toBe(status);
    }
  });

  it('REQ-601: the security page lists every published workflow, highest score first', async () => {
    const risks = async () => {
      const res = await h.app.inject({ method: 'GET', url: '/security/posture', headers: AUTH });
      expect(res.statusCode, res.body).toBe(200);
      return SecurityPostureResponse.parse(JSON.parse(res.body)).workflow_risks;
    };
    await sql`INSERT INTO ai_budgets (workspace_id, scope, workflow_id, limit_micros)
              VALUES (${DEFAULT_WORKSPACE_ID}, 'workspace', '', 1000000)`.execute(h.db);
    try {
      expect((await risks()).find((r) => r.workflow_id === 'wf_support_triage')?.score).toBe(4);
    } finally {
      await sql`DELETE FROM ai_budgets WHERE scope = 'workspace'`.execute(h.db);
    }
    expect(await risks()).toEqual([
      { workflow_id: 'wf_slow_fulfillment', version: 1, level: 'medium', score: 5 },
      { workflow_id: 'wf_support_triage', version: 1, level: 'medium', score: 5 },
      { workflow_id: 'wf_runaway', version: 1, level: 'low', score: 2 },
      { workflow_id: 'wf_expense_approval', version: 1, level: 'low', score: 1 },
    ]);
  });
});

describe('workflow risk (graded)', () => {
  it('REQ-601: the graded profile has no such route', async () => {
    const h = await startApi();
    try {
      await h.seed();
      const res = await h.app.inject({
        method: 'GET',
        url: '/workflows/wf_support_triage/risk',
        headers: AUTH,
      });
      expect(res.statusCode).toBe(404);
    } finally {
      await h.close();
    }
  });
});
