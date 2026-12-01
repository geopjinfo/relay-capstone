import { describe, expect, it } from 'vitest';
import { loadCatalogs } from '../../../src/catalog/load-catalog.js';
import { parseDefinition, type WorkflowDefinition } from '../../../src/definition/definition.js';
import {
  checkMatchInputParams,
  createMatchInputExecutor,
  MATCH_INPUT_CACHED_CASES,
} from '../../../src/executors/match-input.js';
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
  it('REQ-623: the routing check names a bad default, a non-object case and a non-object schema', () => {
    const paths = (r: Record<string, unknown>) =>
      checkMatchInputParams(r).map((p) => [p.code, p.path]);
    expect(
      paths({
        cases: [
          'text',
          { route: 'b', schema: 'object' },
          { route: 'c', schema: { type: 'object' } },
        ],
        default: 'Not A Route',
      }),
    ).toEqual([
      ['invalid_param_type', 'routing.default'],
      ['invalid_param_type', 'routing.cases.0'],
      ['invalid_param_type', 'routing.cases.1.schema'],
    ]);
    expect(paths({ cases: [{ route: 'a', schema: { type: 'object' } }], default: 7 })).toEqual([
      ['invalid_param_type', 'routing.default'],
    ]);
  });

  it('REQ-623: a value rendered as JSON text is parsed back; text that is not a JSON object matches nothing', async () => {
    const executor = createMatchInputExecutor();
    const run = async (value: unknown) => {
      const outcome = plan({ text: 'hi' }, { value: '{{trigger.body}}', routing });
      if (outcome.kind !== 'step') throw new Error(outcome.kind);
      const planned = { ...outcome.planned, input: { ...outcome.planned.input, value } };
      return executor.execute(planned, ctx);
    };
    await expect(run('{"text":"hi"}')).resolves.toMatchObject({ output: { matched: true } });
    await expect(run('[1]')).resolves.toMatchObject({ output: { matched: false } });
    await expect(run('{not json')).resolves.toMatchObject({ output: { matched: false } });
    await expect(run(42)).resolves.toMatchObject({ output: { matched: false } });
  });

  it('REQ-623: a case schema over 8 KiB is invalid_input_schema, like any rule of the grammar', () => {
    const props = Object.fromEntries(
      Array.from({ length: 99 }, (_, i) => [
        `p${String(i)}`,
        { type: 'string', description: 'd'.repeat(80) },
      ]),
    );
    const res = validateDefinition(
      definition({
        value: '{{trigger.body}}',
        routing: { cases: [{ route: 'big', schema: { type: 'object', properties: props } }] },
      }),
      pack,
      { extension },
    );
    expect(res.ok ? [] : res.errors.map((e) => [e.code, e.path])).toEqual([
      ['invalid_input_schema', 'nodes.0.params.routing.cases.0.schema'],
    ]);
  });

  it('REQ-623: a definition lists at most 20 cases across its match_input nodes, so publish stays bounded', () => {
    const cases = (prefix: string, n: number) =>
      Array.from({ length: n }, (_, i) => ({
        route: `${prefix}${String(i)}`,
        schema: { type: 'object' },
      }));
    const parsed = parseDefinition({
      id: 'wf_many',
      name: 'Many',
      trigger: { type: 'manual' },
      entry: 'a',
      limits: { max_steps: 5 },
      nodes: ['a', 'b', 'c'].map((id, i) => ({
        id,
        type: 'match_input',
        params: { value: '{{trigger.body}}', routing: { cases: cases(id, 20) } },
        next: i < 2 ? ['b', 'c'][i] : null,
      })),
    });
    if (!parsed.ok) throw new Error(JSON.stringify(parsed.issues));
    const res = validateDefinition(parsed.definition, pack, { extension });
    // The first node uses the whole budget; each later one is refused without compiling.
    expect(res.ok ? [] : res.errors.map((e) => [e.code, e.path])).toEqual([
      ['invalid_param_type', 'nodes.1.params.routing.cases'],
      ['invalid_param_type', 'nodes.2.params.routing.cases'],
    ]);
  });

  it('REQ-623: a missing or non-object routing is reported once, by the param check', () => {
    const codes = (params: Record<string, unknown>) => {
      const res = validateDefinition(definition(params), pack, { extension });
      return res.ok ? [] : res.errors.map((e) => [e.code, e.path]);
    };
    expect(codes({ value: '{{trigger.body}}' })).toEqual([
      ['missing_required_param', 'nodes.0.params.routing'],
    ]);
    expect(codes({ value: '{{trigger.body}}', routing: 'x' })).toEqual([
      ['invalid_param_type', 'nodes.0.params.routing'],
    ]);
  });

  it('REQ-623: routing that no longer passes the checks fails the step, never a silent default', async () => {
    await expect(
      route({ text: 'hi' }, { cases: [{ route: 'a', schema: { anyOf: [] } }], default: 'b' }),
    ).resolves.toMatchObject({
      kind: 'failed',
      class: 'permanent',
      error: { code: 'invalid_routing' },
    });
  });

  it('REQ-623: one executor reuses its compiled routing across steps', async () => {
    const outcome = plan({ text: 'hi' }, { value: '{{trigger.body}}', routing });
    if (outcome.kind !== 'step') throw new Error(outcome.kind);
    let compiles = 0;
    const executor = createMatchInputExecutor({ onCompile: () => (compiles += 1) });
    for (let i = 0; i < 21; i++) await executor.execute(outcome.planned, ctx);
    expect(compiles).toBe(1);
  });

  it('REQ-623: the cache is bounded by compiled cases, evicting the least recently used routing', async () => {
    let compiles = 0;
    const executor = createMatchInputExecutor({ onCompile: () => (compiles += 1) });
    // Each routing holds 20 cases, so the cache keeps MATCH_INPUT_CACHED_CASES / 20 of them.
    const kept = Math.floor(MATCH_INPUT_CACHED_CASES / 20);
    const wide = (n: number) => ({
      cases: Array.from({ length: 20 }, (_, i) => ({
        route: `r${String(i)}`,
        schema: { type: 'object', required: [`f${String(n)}_${String(i)}`] },
      })),
      default: 'none',
    });
    const step = (n: number) => {
      const outcome = plan({ text: 'hi' }, { value: '{{trigger.body}}', routing: wide(n) });
      if (outcome.kind !== 'step') throw new Error(outcome.kind);
      return executor.execute(outcome.planned, ctx);
    };
    for (let n = 0; n < kept; n++) await step(n);
    expect(compiles).toBe(kept);
    await step(0); // still cached, and now the most recently used
    expect(compiles).toBe(kept);
    await step(kept); // over budget: evicts routing 1, the least recently used
    await step(0);
    expect(compiles).toBe(kept + 1);
    await step(1);
    expect(compiles).toBe(kept + 2);
    // About 300 Ajv compiles: well under a second alone, past the 5 s default under coverage on a busy runner.
  }, 30_000);
});
