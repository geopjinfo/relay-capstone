import { describe, expect, it } from 'vitest';
import { loadCatalogs } from '../../../src/catalog/load-catalog.js';
import { parseDefinition, type WorkflowDefinition } from '../../../src/definition/definition.js';
import { createMatchInputExecutor } from '../../../src/executors/match-input.js';
import { planNextStep, type PlanOutcome } from '../../../src/planner/plan-next-step.js';
import { validateDefinition } from '../../../src/validate/validate-definition.js';
import { readPackJson } from '../../support/pack-data.js';

const { pack, extension } = loadCatalogs(readPackJson('node_catalog.json'), { extension: true });
const ctx = { attempt: 1, signal: new AbortController().signal };

const routing = {
  cases: [
    {
      route: 'order',
      schema: {
        type: 'object',
        required: ['order_id'],
        properties: { order_id: { type: 'string', minLength: 3 } },
      },
    },
    { route: 'question', schema: { type: 'object', required: ['text'] } },
  ],
  default: 'other',
};

function definition(params: Record<string, unknown>): WorkflowDefinition {
  const parsed = parseDefinition({
    id: 'wf_route',
    name: 'Route',
    trigger: { type: 'manual' },
    entry: 'shape',
    limits: { max_steps: 5 },
    nodes: [
      { id: 'shape', type: 'match_input', params, next: 'say' },
      {
        id: 'say',
        type: 'notify',
        params: { channel: 'chat', to: '#x', message: 'hi' },
        next: null,
      },
    ],
  });
  if (!parsed.ok) throw new Error(JSON.stringify(parsed.issues));
  return parsed.definition;
}

function plan(body: unknown, params: Record<string, unknown>, ext = extension): PlanOutcome {
  return planNextStep({
    runId: 'run_1',
    definition: definition(params),
    catalog: pack,
    extension: ext,
    stepsExecuted: 0,
    currentNodeId: 'shape',
    openStep: null,
    scope: { trigger: { body }, nodes: {} },
    stepCeiling: 100,
    latestGate: null,
    lastSensitiveStepSeq: null,
  });
}

async function route(body: unknown, r: unknown = routing) {
  const outcome = plan(body, { value: '{{trigger.body}}', routing: r });
  if (outcome.kind !== 'step') throw new Error(`unexpected plan ${outcome.kind}`);
  return createMatchInputExecutor().execute(outcome.planned, ctx);
}

describe('match_input (REQ-623)', () => {
  it('REQ-623: the first case whose schema the body matches names the route', async () => {
    await expect(route({ order_id: 'ord_1', text: 'where?' })).resolves.toEqual({
      kind: 'succeeded',
      output: { route: 'order', matched: true, case_index: 0 },
      next: 'say',
    });
    await expect(route({ text: 'hello' })).resolves.toMatchObject({
      output: { route: 'question', matched: true, case_index: 1 },
    });
    // order_id too short: the order case fails, so routing falls through, never errors.
    await expect(route({ order_id: 'x', text: 'hi' })).resolves.toMatchObject({
      output: { route: 'question' },
    });
  });

  it('REQ-623: no match takes the default; with no default the step fails permanently', async () => {
    await expect(route({ image: 'x.png' })).resolves.toMatchObject({
      kind: 'succeeded',
      output: { route: 'other', matched: false, case_index: null },
    });
    const noDefault = { cases: routing.cases };
    await expect(route({ image: 'x.png' }, noDefault)).resolves.toMatchObject({
      kind: 'failed',
      class: 'permanent',
      error: { code: 'no_route_matched' },
    });
  });

  it('REQ-623: a value that is not a JSON object matches no case', async () => {
    const outcome = plan({ text: 'hi' }, { value: '{{trigger.body.text}}', routing });
    if (outcome.kind !== 'step') throw new Error(outcome.kind);
    await expect(createMatchInputExecutor().execute(outcome.planned, ctx)).resolves.toMatchObject({
      output: { route: 'other', matched: false },
    });
  });

  it('REQ-623: it is not a side effect, so a crash just runs it again with the same answer', () => {
    const outcome = plan({ text: 'hi' }, { value: '{{trigger.body}}', routing });
    if (outcome.kind !== 'step') throw new Error(outcome.kind);
    expect(outcome.planned.isSideEffect).toBe(false);
    expect(outcome.planned.idempotencyKey).toBeNull();
    expect(outcome.planned.nodeType).toBe('match_input');
  });

  it('REQ-623: publish accepts match_input only with the extension catalog', () => {
    const def = definition({ value: '{{trigger.body}}', routing });
    expect(validateDefinition(def, pack, { extension }).ok).toBe(true);
    const off = validateDefinition(def, pack, {});
    expect(off.ok ? [] : off.errors.map((e) => [e.code, e.path])).toEqual([
      ['invalid_node_type', 'nodes.0.type'],
    ]);
  });

  it('REQ-623: publish names each routing problem by path', () => {
    const problems = (r: unknown) => {
      const res = validateDefinition(definition({ value: '{{trigger.body}}', routing: r }), pack, {
        extension,
      });
      return res.ok ? [] : res.errors.map((e) => [e.code, e.path]);
    };
    expect(problems({ cases: [] })).toEqual([
      ['invalid_param_type', 'nodes.0.params.routing.cases'],
    ]);
    expect(
      problems({
        cases: [
          { route: 'a', schema: { type: 'object' } },
          { route: 'a', schema: { type: 'object' }, extra: 1 },
          { route: 'Bad', schema: { type: 'object', anyOf: [] } },
        ],
        default: 'a',
        other: true,
      }),
    ).toEqual([
      ['invalid_param_type', 'nodes.0.params.routing.other'],
      ['invalid_param_type', 'nodes.0.params.routing.cases.0.route'],
      ['invalid_param_type', 'nodes.0.params.routing.cases.1.extra'],
      ['invalid_param_type', 'nodes.0.params.routing.cases.1.route'],
      ['invalid_param_type', 'nodes.0.params.routing.cases.2.route'],
      ['invalid_input_schema', 'nodes.0.params.routing.cases.2.schema'],
    ]);
    expect(
      problems({
        cases: Array.from({ length: 21 }, (_, i) => ({
          route: `r${String(i)}`,
          schema: { type: 'object' },
        })),
      }),
    ).toEqual([['invalid_param_type', 'nodes.0.params.routing.cases']]);
  });
});
