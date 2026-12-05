import { describe, expect, it } from 'vitest';
import { loadCatalog } from '../../../src/catalog/load-catalog.js';
import { loadSeedWorkflows } from '../../../src/definition/seed-workflows.js';
import type { WorkflowDefinition } from '../../../src/definition/definition.js';
import {
  planNextStep,
  type OpenStep,
  type PlanInput,
  type PlanOutcome,
} from '../../../src/planner/plan-next-step.js';
import { aiExecutor } from '../../../src/executors/ai.js';
import { FakeAiProvider } from '../../../src/testing/fake-ai-provider.js';
import { resolveParams, type TemplateScope } from '../../../src/templates/resolve.js';
import { readPackJson } from '../../support/pack-data.js';

const catalog = loadCatalog(readPackJson('node_catalog.json'));
const seeds = loadSeedWorkflows(readPackJson('seed_workflows.json'));

function seed(id: string): WorkflowDefinition {
  const found = seeds.find((s) => s.id === id);
  if (found === undefined) throw new Error(`no seed ${id}`);
  return found;
}

const emptyScope: TemplateScope = { trigger: { body: {} }, nodes: {} };

function plan(overrides: Partial<PlanInput> & { definition: WorkflowDefinition }): PlanOutcome {
  return planNextStep({
    runId: 'run_1',
    catalog,
    stepsExecuted: 0,
    currentNodeId: overrides.definition.entry,
    openStep: null,
    scope: emptyScope,
    latestGate: null,
    stepCeiling: 1000,
    lastSensitiveStepSeq: null,
    ...overrides,
  });
}

describe('planNextStep', () => {
  it('REQ-571: the provider sees only the masked prompt, on the first call and the repair, and so do the attempts', async () => {
    const definition: WorkflowDefinition = {
      ...seed('wf_support_triage'),
      redaction: { patterns: ['email', 'phone'] },
    };
    const scope: TemplateScope = {
      trigger: { body: { message: 'I am ann@example.com, call +1 415 555 0134', order_id: 'o1' } },
      nodes: {},
    };
    const planned = plan({ definition, scope });
    if (planned.kind !== 'step') throw new Error(planned.kind);
    const provider = new FakeAiProvider({ mode: 'malformed', malformedCalls: 1 });
    const result = await aiExecutor({
      provider,
      model: 'alpha-small',
      maxTokens: 1024,
      timeoutMs: 15_000,
    }).execute(planned.planned, { attempt: 1, signal: new AbortController().signal });
    expect(provider.calls).toHaveLength(2);
    const sent = JSON.stringify(provider.calls.map((c) => c.messages));
    const stored = JSON.stringify(result.kind === 'succeeded' ? result.attempts : null);
    for (const text of [sent, stored, JSON.stringify(planned.planned.input)]) {
      expect(text).not.toContain('ann@example.com');
      expect(text).not.toContain('555 0134');
      expect(text).toContain('I am [email], call [phone]');
    }
  });

  it('REQ-571: with no redaction block, every seed ai prompt plans exactly as the plain resolver renders it', () => {
    const scope: TemplateScope = {
      trigger: { body: { message: 'me@example.com +1 415 555 0134', order_id: 'o1' } },
      nodes: {},
    };
    const ai = seeds.flatMap((s) =>
      s.nodes.filter((n) => n.type === 'ai').map((n) => [s, n] as const),
    );
    expect(ai.length).toBeGreaterThan(0);
    for (const [definition, node] of ai) {
      expect(definition).not.toHaveProperty('redaction');
      const outcome = plan({ definition, scope, currentNodeId: node.id });
      if (outcome.kind !== 'step') throw new Error(outcome.kind);
      expect({ ok: true, value: outcome.planned.input }).toEqual(
        resolveParams(node.params ?? {}, outcome.planned.spec, scope),
      );
    }
  });

  it("REQ-571: an ai step's prompt is masked by the definition's redaction rules, on plan and on resume", () => {
    const base = seed('wf_support_triage');
    const definition: WorkflowDefinition = {
      ...base,
      redaction: { paths: ['trigger.body.order_id'], patterns: ['email'] },
    };
    const scope: TemplateScope = {
      trigger: { body: { message: 'Refund me, I am ann@example.com', order_id: 'ord_7' } },
      nodes: {},
    };
    const first = plan({ definition, scope });
    if (first.kind !== 'step') throw new Error(first.kind);
    const prompt = String(first.planned.input['prompt']);
    expect(prompt).toContain('Refund me, I am [email]');
    expect(prompt).toContain('Order ID: [masked]');
    expect(prompt).not.toContain('ann@example.com');
    expect(prompt).not.toContain('ord_7');
    const resumed = plan({
      definition,
      scope,
      stepsExecuted: 1,
      openStep: {
        stepSeq: 1,
        nodeId: 'classify',
        nodeType: 'ai',
        status: 'retry_wait',
        idempotencyKey: null,
        attempt: 1,
      },
    });
    expect(resumed).toMatchObject({ kind: 'resume', planned: { input: { prompt } } });
    // Without the block the prompt is v1's, and other steps never see the rules.
    const plain = plan({ definition: base, scope });
    if (plain.kind !== 'step') throw new Error(plain.kind);
    expect(String(plain.planned.input['prompt'])).toContain('ann@example.com');
    const gate = plan({
      definition,
      scope: { ...scope, nodes: { classify: { output: { priority: 'high', summary: 's' } } } },
      currentNodeId: 'refund_gate',
      stepsExecuted: 2,
    });
    if (gate.kind !== 'step') throw new Error(gate.kind);
    expect(String(gate.planned.input['message'])).toContain('ord_7');
  });

  it('REQ-581: a saved re-ask plans and resumes at the same sequence with literal input', () => {
    const definition = seed('wf_expense_approval');
    const reask = {
      definition,
      currentNodeId: 'finance_gate',
      stepsExecuted: 4,
      recoveryContinuation: {
        gateNodeId: 'finance_gate',
        gateStepSeq: 5,
        message: 'Approve {{literal}}',
      },
    };
    const result = plan(reask);
    expect(result).toMatchObject({
      kind: 'step',
      planned: { stepSeq: 5, input: { message: 'Approve {{literal}}' }, idempotencyKey: null },
    });
    expect(
      plan({
        ...reask,
        stepsExecuted: 5,
        openStep: {
          stepSeq: 5,
          nodeId: 'finance_gate',
          nodeType: 'approval',
          status: 'waiting',
          idempotencyKey: null,
          attempt: 1,
        },
      }),
    ).toMatchObject({
      kind: 'resume',
      planned: { stepSeq: 5, input: { message: 'Approve {{literal}}' } },
    });
  });

  it('REQ-057: allocates step_seq = steps_executed + 1 for a new step; a GET gets no key', () => {
    const outcome = plan({
      definition: seed('wf_runaway'),
      stepsExecuted: 4,
      currentNodeId: 'check_order',
    });
    expect(outcome.kind).toBe('step');
    if (outcome.kind !== 'step') return;
    expect(outcome.planned).toMatchObject({
      runId: 'run_1',
      stepSeq: 5,
      nodeType: 'http_request',
      idempotencyKey: null,
      isSideEffect: false,
    });
    expect(outcome.planned.input['method']).toBe('GET');
    expect(String(outcome.planned.input['url'])).toContain('/orders/');
    expect(outcome.planned.node.id).toBe('check_order');
    expect(outcome.planned.result).toBeUndefined();
  });

  it('REQ-009: marks notify, order_action and non-GET http_request as side effects', () => {
    const fulfil = seed('wf_slow_fulfillment');
    const scope: TemplateScope = {
      trigger: { body: { order_id: 'ord_1', customer_email: 'a@example.com' } },
      nodes: {},
    };
    const confirm = plan({ definition: fulfil, currentNodeId: 'confirm', scope });
    const shipment = plan({
      definition: fulfil,
      currentNodeId: 'create_shipment',
      scope,
      stepsExecuted: 2,
    });
    const pause = plan({
      definition: fulfil,
      currentNodeId: 'pack_delay',
      scope,
      stepsExecuted: 1,
    });
    expect(confirm.kind === 'step' && confirm.planned.isSideEffect).toBe(true);
    expect(shipment.kind === 'step' && shipment.planned).toMatchObject({
      isSideEffect: true,
      idempotencyKey: 'run_1:3',
    });
    expect(pause.kind === 'step' && pause.planned.isSideEffect).toBe(false);
  });

  it('REQ-011: resolves the input from the scope before the step runs', () => {
    const outcome = plan({
      definition: seed('wf_slow_fulfillment'),
      currentNodeId: 'confirm',
      scope: {
        trigger: { body: { order_id: 'ord_9', customer_email: 'c@example.com' } },
        nodes: {},
      },
    });
    expect(outcome.kind === 'step' && outcome.planned.input['to']).toBe('c@example.com');
  });

  it('REQ-011: an unresolvable template still takes a step_seq and comes back as a failed result', () => {
    const outcome = plan({
      definition: seed('wf_slow_fulfillment'),
      currentNodeId: 'confirm',
      stepsExecuted: 0,
    });
    expect(outcome.kind).toBe('step');
    if (outcome.kind !== 'step') return;
    expect(outcome.planned.stepSeq).toBe(1);
    expect(outcome.planned.result).toMatchObject({
      kind: 'failed',
      class: 'permanent',
      error: { code: 'template_unresolved' },
    });
    // A preset failure is never dispatched, so it carries no key and isn't a side effect.
    expect(outcome.planned).toMatchObject({ isSideEffect: false, idempotencyKey: null });
  });

  it('REQ-019: refuses a new step once steps_executed reaches max_steps, naming the cap', () => {
    const runaway = seed('wf_runaway');
    expect(plan({ definition: runaway, stepsExecuted: 11, currentNodeId: 'hold' }).kind).toBe(
      'step',
    );
    const outcome = plan({ definition: runaway, stepsExecuted: 12, currentNodeId: 'hold' });
    expect(outcome).toEqual({
      kind: 'cap_exceeded',
      nodeId: 'hold',
      error: { code: 'max_steps_exceeded', message: 'Run exceeded limits.max_steps (12)' },
    });
  });

  it('REQ-058: the engine ceiling caps a definition whose max_steps is above it, with the same code', () => {
    const runaway = seed('wf_runaway');
    const huge = { ...runaway, limits: { ...runaway.limits, max_steps: 1_000_000 } };
    expect(plan({ definition: huge, stepsExecuted: 999, currentNodeId: 'hold' }).kind).toBe('step');
    expect(plan({ definition: huge, stepsExecuted: 1000, currentNodeId: 'hold' })).toEqual({
      kind: 'cap_exceeded',
      nodeId: 'hold',
      error: {
        code: 'max_steps_exceeded',
        message: 'Run exceeded the engine step ceiling (1000)',
      },
    });
    // Below the ceiling, the definition's own cap still wins and is the one named.
    expect(
      plan({ definition: runaway, stepsExecuted: 12, currentNodeId: 'hold', stepCeiling: 20 }),
    ).toMatchObject({ error: { message: 'Run exceeded limits.max_steps (12)' } });
    // On a tie, raising max_steps wouldn't help, so the ceiling is the one named.
    expect(
      plan({ definition: runaway, stepsExecuted: 12, currentNodeId: 'hold', stepCeiling: 12 }),
    ).toMatchObject({ error: { message: 'Run exceeded the engine step ceiling (12)' } });
  });

  it('REQ-058: a ceiling that is not a positive integer is a wiring bug and throws', () => {
    for (const stepCeiling of [0, -1, 1.5, Number.NaN]) {
      expect(() => plan({ definition: seed('wf_runaway'), stepCeiling })).toThrow(/stepCeiling/);
    }
  });

  it('REQ-019: counts loop repeats, so wf_runaway is stopped after its 12th execution', () => {
    const runaway = seed('wf_runaway');
    const loop = ['check_order', 'is_shipped', 'hold'];
    const executed: string[] = [];
    let stepsExecuted = 0;
    for (;;) {
      const nodeId = loop[stepsExecuted % loop.length] ?? 'check_order';
      const outcome = plan({ definition: runaway, stepsExecuted, currentNodeId: nodeId });
      if (outcome.kind !== 'step') {
        expect(outcome.kind).toBe('cap_exceeded');
        break;
      }
      executed.push(outcome.planned.node.id);
      stepsExecuted = outcome.planned.stepSeq;
    }
    expect(executed).toHaveLength(12);
    expect(stepsExecuted).toBe(12);
  });

  const openRow: OpenStep = {
    stepSeq: 3,
    nodeId: 'create_shipment',
    nodeType: 'http_request',
    status: 'dispatching',
    idempotencyKey: 'run_1:3',
    attempt: 1,
  };

  it('REQ-053: resumes an open row with its step_seq and key, re-resolving the same input, without allocating', () => {
    const scope: TemplateScope = { trigger: { body: { order_id: 'ord_1' } }, nodes: {} };
    const fresh = plan({
      definition: seed('wf_slow_fulfillment'),
      stepsExecuted: 2,
      currentNodeId: 'create_shipment',
      scope,
    });
    const outcome = plan({
      definition: seed('wf_slow_fulfillment'),
      stepsExecuted: 3,
      currentNodeId: 'create_shipment',
      openStep: openRow,
      scope,
    });
    expect(outcome.kind).toBe('resume');
    if (outcome.kind !== 'resume' || fresh.kind !== 'step') return;
    expect(outcome.planned).toMatchObject({
      stepSeq: 3,
      idempotencyKey: 'run_1:3',
      isSideEffect: true,
    });
    expect(outcome.planned.input).toEqual(fresh.planned.input);
    expect(outcome.open).toBe(openRow);
  });

  it('REQ-053: a resume is never refused by the cap, since it does not take a new step_seq', () => {
    const runaway = seed('wf_runaway');
    const outcome = plan({
      definition: runaway,
      stepsExecuted: 12,
      currentNodeId: 'hold',
      openStep: {
        stepSeq: 12,
        nodeId: 'hold',
        nodeType: 'delay',
        status: 'waiting',
        idempotencyKey: null,
        attempt: 1,
      },
    });
    expect(outcome.kind).toBe('resume');
  });

  it('REQ-053: resumes a retry_wait row and a waiting delay row; a pure row has no key', () => {
    const scope: TemplateScope = { trigger: { body: { order_id: 'ord_1' } }, nodes: {} };
    const retry = plan({
      definition: seed('wf_slow_fulfillment'),
      openStep: { ...openRow, status: 'retry_wait', attempt: 2 },
      scope,
    });
    expect(retry).toMatchObject({
      kind: 'resume',
      planned: { stepSeq: 3, idempotencyKey: 'run_1:3' },
    });
    const delay = plan({
      definition: seed('wf_slow_fulfillment'),
      openStep: {
        stepSeq: 2,
        nodeId: 'pack_delay',
        nodeType: 'delay',
        status: 'waiting',
        idempotencyKey: null,
        attempt: 1,
      },
      scope,
    });
    expect(delay).toMatchObject({
      kind: 'resume',
      planned: { stepSeq: 2, isSideEffect: false, idempotencyKey: null },
    });
  });

  it('REQ-060: fails the run when a stored key is not the one for its step_seq', () => {
    const scope: TemplateScope = { trigger: { body: { order_id: 'ord_1' } }, nodes: {} };
    for (const idempotencyKey of ['run_1:3:2', 'run_other:3', null]) {
      expect(
        plan({
          definition: seed('wf_slow_fulfillment'),
          openStep: { ...openRow, idempotencyKey },
          scope,
        }),
      ).toMatchObject({
        kind: 'snapshot_mismatch',
      });
    }
  });

  it('REQ-060: a resume whose input no longer resolves fails the run instead of reporting a step that never ran', () => {
    const outcome = plan({
      definition: seed('wf_slow_fulfillment'),
      openStep: openRow,
      scope: emptyScope,
    });
    expect(outcome).toMatchObject({
      kind: 'snapshot_mismatch',
      error: { code: 'snapshot_mismatch' },
    });
    if (outcome.kind === 'snapshot_mismatch')
      expect(outcome.error.message).toContain('no longer resolves');
  });

  it('REQ-060: fails the run when the open row does not match the snapshot node', () => {
    const fulfil = seed('wf_slow_fulfillment');
    expect(
      plan({ definition: fulfil, openStep: { ...openRow, nodeType: 'notify' } }),
    ).toMatchObject({
      kind: 'snapshot_mismatch',
      error: { code: 'snapshot_mismatch' },
    });
    expect(plan({ definition: fulfil, openStep: { ...openRow, nodeId: 'ghost' } })).toMatchObject({
      kind: 'snapshot_mismatch',
    });
  });

  it('returns finished when there is no node left to run', () => {
    expect(plan({ definition: seed('wf_runaway'), currentNodeId: null, stepsExecuted: 3 })).toEqual(
      { kind: 'finished' },
    );
  });

  it('throws on a current node the snapshot does not have, since a validated snapshot cannot', () => {
    expect(() => plan({ definition: seed('wf_runaway'), currentNodeId: 'ghost' })).toThrow(
      expect.objectContaining({ code: 'unreachable' }),
    );
  });
});
