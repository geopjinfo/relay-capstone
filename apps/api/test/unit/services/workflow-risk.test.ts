import { readdirSync, readFileSync } from 'node:fs';
import { parseDefinition, type WorkflowDefinition } from '@relay/engine';
import { describe, expect, it } from 'vitest';
import { riskOf, type RiskContext } from '../../../src/services/workflow-risk.js';
import { budgetedFor } from '../../../src/services/workflow-risk-service.js';

const root = new URL('../../../../../', import.meta.url);
const json = (path: string): unknown => JSON.parse(readFileSync(new URL(path, root), 'utf8'));

function definition(raw: unknown): WorkflowDefinition {
  const parsed = parseDefinition(raw);
  if (!parsed.ok) throw new Error(JSON.stringify(parsed.issues));
  return parsed.definition;
}

const field = (raw: unknown, key: string): unknown =>
  typeof raw === 'object' && raw !== null && key in raw
    ? Object.entries(raw).find(([k]) => k === key)?.[1]
    : undefined;

const seedList = field(json('pack/data/seed_workflows.json'), 'workflows');
const seeds = new Map(
  (Array.isArray(seedList) ? seedList : []).map((raw) => {
    const def = definition(raw);
    return [def.id, def];
  }),
);
const templates = new Map(
  readdirSync(new URL('templates/', root), { withFileTypes: true })
    .filter((e) => e.isDirectory())
    .map((e) => [
      e.name,
      definition(field(json(`templates/${e.name}/manifest.json`), 'definition')),
    ]),
);

const NONE: RiskContext = { declared: new Map(), budgeted: false };
const summary = (def: WorkflowDefinition, ctx = NONE) => {
  const r = riskOf(def, ctx);
  return `${r.level} ${String(r.score)}`;
};

const base = {
  id: 'wf_risk',
  name: 'Risk',
  limits: { max_steps: 20 },
  trigger: { type: 'manual' },
};
const pay = (id: string, next?: string) => ({
  id,
  type: 'order_action',
  params: { action: 'refund', order_id: 'o1' },
  ...(next === undefined ? {} : { next }),
});
const gate = (id: string, next: string) => ({
  id,
  type: 'approval',
  params: { message: 'ok?' },
  next,
});

describe('workflow risk rubric (REQ-601)', () => {
  it('REQ-601: every seed scores to its fixed level', () => {
    expect(Object.fromEntries([...seeds].map(([id, def]) => [id, summary(def)]))).toEqual({
      wf_support_triage: 'medium 5',
      wf_expense_approval: 'low 1',
      wf_slow_fulfillment: 'medium 5',
      wf_runaway: 'low 2',
    });
  });

  it('REQ-601: every template scores to its fixed level', () => {
    expect(Object.fromEntries([...templates].map(([id, def]) => [id, summary(def)]))).toEqual({
      content_moderation: 'high 7',
      damaged_item_replacement: 'medium 5',
      deploy_approval: 'medium 4',
      discount_approval: 'medium 4',
      github_issue_triage: 'medium 5',
      incident_alert_triage: 'high 8',
      invoice_approval: 'high 7',
      lead_qualification: 'high 8',
      new_hire_onboarding: 'low 2',
      onboarding_with_subworkflows: 'low 2',
      order_equipment: 'low 1',
      order_fraud_hold: 'high 10',
      provision_accounts: 'medium 3',
      refund_risk_check: 'medium 4',
      research_agent: 'medium 3',
      scheduled_health_check: 'low 2',
      signup_enrichment: 'high 8',
      stripe_dispute_review: 'low 1',
      support_agent_guardrails: 'medium 6',
      wait_for_photo: 'high 7',
      wf_expense_approval: 'low 1',
      wf_incident_rollback: 'medium 5',
      wf_refund_once: 'medium 5',
      wf_runaway: 'low 2',
      wf_slow_fulfillment: 'medium 5',
      wf_support_triage: 'medium 5',
      wf_triage_guarded: 'medium 4',
      zendesk_ticket_triage: 'medium 5',
    });
  });

  it('REQ-601: the triage seed lists each reason with its guards, in step order', () => {
    const r = riskOf(seeds.get('wf_support_triage') ?? definition({}), NONE);
    expect(r.reasons.map((x) => [x.touch, x.nodeId, x.points, x.guards])).toEqual([
      ['ai_untrusted', 'classify', 2, []],
      ['money', 'issue_refund', 1, ['approval', 'idempotency']],
      ['message', 'notify_customer', 0, ['approval']],
      ['message', 'notify_support', 1, []],
      ['ai_spend', null, 1, []],
    ]);
    expect(r.reasons[0]?.text).toBe('Step "classify" gives run data to a model');
  });

  it('REQ-601: a money step no approval covers is high whatever the score', () => {
    const r = riskOf(definition({ ...base, entry: 'pay', nodes: [pay('pay')] }), NONE);
    expect(r).toMatchObject({ level: 'high', score: 3 });
    expect(r.reasons[0]?.guards).toEqual(['idempotency']);
  });

  it('REQ-601: an approval counts only when it is on every path to the step', () => {
    const branchy = definition({
      ...base,
      entry: 'check',
      nodes: [
        {
          id: 'check',
          type: 'condition',
          params: { left: '{{trigger.body.big}}', op: 'equals', right: 'yes' },
          on_true: 'gate',
          on_false: 'pay',
        },
        { id: 'gate', type: 'approval', params: { message: 'ok?' }, next: 'pay' },
        pay('pay'),
      ],
    });
    expect(riskOf(branchy, NONE).level).toBe('high');
    const gated = definition({
      ...base,
      entry: 'gate',
      nodes: [
        { id: 'gate', type: 'approval', params: { message: 'ok?' }, next: 'pay' },
        pay('pay'),
      ],
    });
    expect(riskOf(gated, NONE)).toMatchObject({ level: 'low', score: 1 });
  });

  it('REQ-601: a writing HTTP step is guarded by an honoured connection badge; a read scores 1', () => {
    const http = (method: string) =>
      definition({
        ...base,
        entry: 'call',
        nodes: [
          {
            id: 'call',
            type: 'http_request',
            params: {
              method,
              url: 'https://example.com/x',
              headers: { authorization: { $connection: 'crm' } },
            },
          },
        ],
      });
    expect(summary(http('POST'))).toBe('medium 3');
    expect(
      summary(http('POST'), { declared: new Map([['crm', 'honoured']]), budgeted: false }),
    ).toBe('low 2');
    expect(summary(http('GET'))).toBe('low 1');
  });

  it('REQ-601: the input guard and a budget lower an AI step; record lowers it less', () => {
    const triage = seeds.get('wf_support_triage') ?? definition({});
    const ai = (policy?: string, budgeted = false) =>
      riskOf(
        definition({
          ...triage,
          ...(policy === undefined ? {} : { guards: { ai_input: policy } }),
        }),
        { declared: new Map(), budgeted },
      ).reasons.filter((r) => r.touch.startsWith('ai_'));
    expect(ai().map((r) => r.points)).toEqual([2, 1]);
    expect(ai('record').map((r) => [r.points, r.guards])).toEqual([
      [1, ['input_guard_record']],
      [1, []],
    ]);
    expect(ai('block').map((r) => [r.points, r.guards])).toEqual([
      [0, ['input_guard']],
      [1, []],
    ]);
    expect(ai('require_approval', true).map((r) => [r.touch, r.points])).toEqual([
      ['ai_untrusted', 0],
    ]);
  });

  it('REQ-601: steps no run reaches add nothing, and the same input always scores the same', () => {
    const def = definition({
      ...base,
      entry: 'gate',
      nodes: [
        { id: 'gate', type: 'approval', params: { message: 'ok?' }, next: 'pay' },
        pay('pay'),
        pay('orphan'),
      ],
    });
    expect(riskOf(def, NONE).reasons.map((r) => r.nodeId)).toEqual(['pay']);
    expect(riskOf(def, NONE)).toEqual(riskOf(def, NONE));
  });
  it('REQ-601: an approval on each branch covers the step, as publish reads it; a second money step after one approval does not', () => {
    const twoGates = definition({
      ...base,
      entry: 'check',
      nodes: [
        {
          id: 'check',
          type: 'condition',
          params: { left: '{{trigger.body.big}}', op: 'equals', right: 'yes' },
          on_true: 'gate_a',
          on_false: 'gate_b',
        },
        gate('gate_a', 'pay'),
        gate('gate_b', 'pay'),
        pay('pay'),
      ],
    });
    expect(riskOf(twoGates, NONE)).toMatchObject({ level: 'low', score: 1 });
    const spent = definition({
      ...base,
      entry: 'gate',
      nodes: [gate('gate', 'first'), pay('first', 'second'), pay('second')],
    });
    const r = riskOf(spent, NONE);
    expect(r.reasons.map((x) => [x.nodeId, x.guards])).toEqual([
      ['first', ['approval', 'idempotency']],
      ['second', ['idempotency']],
    ]);
    expect(r.level).toBe('high');
  });

  it('REQ-601: send_email is a message, a step with no method is a write, a read call_operation is a read, and an agent is never guard-credited', () => {
    const one = (node: Record<string, unknown>, guards?: Record<string, string>) =>
      riskOf(
        definition({
          ...base,
          entry: 'x',
          ...(guards === undefined ? {} : { guards }),
          nodes: [{ id: 'x', ...node }],
        }),
        { declared: new Map(), budgeted: true },
      ).reasons.map((r) => [r.touch, r.points]);
    expect(
      one({ type: 'send_email', params: { to: 'a@example.com', subject: 's', body: 'b' } }),
    ).toEqual([['message', 1]]);
    expect(one({ type: 'http_request', params: { url: 'https://example.com/x' } })).toEqual([
      ['data_write', 3],
    ]);
    expect(one({ type: 'call_operation', params: { method: 'GET' } })).toEqual([
      ['external_http', 1],
    ]);
    expect(one({ type: 'agent', params: {} }, { ai_input: 'block' })).toEqual([
      ['ai_untrusted', 2],
    ]);
  });

  it('REQ-601: a budget covers a workflow when it is workspace-wide, its own, or a run cap for every workflow', () => {
    const b = (scope: 'workspace' | 'workflow' | 'run', workflowId: string) => ({
      scope,
      workflowId,
      limitMicros: '1',
      updatedAt: new Date(0),
      updatedBy: null,
      spentMicros: null,
    });
    expect(budgetedFor([b('workspace', '')], 'wf_a')).toBe(true);
    expect(budgetedFor([b('workflow', 'wf_a')], 'wf_a')).toBe(true);
    expect(budgetedFor([b('run', '')], 'wf_a')).toBe(true);
    expect(budgetedFor([b('run', 'wf_a')], 'wf_a')).toBe(true);
    expect(budgetedFor([b('workflow', 'wf_b'), b('run', 'wf_b')], 'wf_a')).toBe(false);
    expect(budgetedFor([], 'wf_a')).toBe(false);
  });
  it('REQ-601: a loop back to the gate ends the walk, and a message after a spent approval is still covered', () => {
    const loop = definition({
      ...base,
      entry: 'gate',
      nodes: [
        gate('gate', 'pay'),
        pay('pay', 'tell'),
        {
          id: 'tell',
          type: 'notify',
          params: { channel: 'email', to: 'a@example.com', message: 'done' },
          next: 'gate',
        },
      ],
    });
    expect(riskOf(loop, NONE).reasons.map((r) => [r.nodeId, r.points, r.guards])).toEqual([
      ['pay', 1, ['approval', 'idempotency']],
      ['tell', 0, ['approval']],
    ]);
  });
});
