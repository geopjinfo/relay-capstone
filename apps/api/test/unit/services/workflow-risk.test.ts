import { readdirSync, readFileSync } from 'node:fs';
import { parseDefinition, type WorkflowDefinition } from '@relay/engine';
import { describe, expect, it } from 'vitest';
import { riskOf, type RiskContext } from '../../../src/services/workflow-risk.js';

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
const pay = (id: string, next?: string, more: Record<string, unknown> = {}) => ({
  id,
  type: 'order_action',
  params: { action: 'refund', order_id: 'o1' },
  ...(next === undefined ? {} : { next }),
  ...more,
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
      damaged_item_replacement: 'medium 5',
      deploy_approval: 'medium 4',
      github_issue_triage: 'medium 5',
      incident_alert_triage: 'high 8',
      invoice_approval: 'high 7',
      lead_qualification: 'high 8',
      refund_risk_check: 'high 7',
      stripe_dispute_review: 'low 1',
      wf_expense_approval: 'low 1',
      wf_runaway: 'low 2',
      wf_slow_fulfillment: 'medium 5',
      wf_support_triage: 'medium 5',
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
});
