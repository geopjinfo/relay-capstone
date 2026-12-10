import { describe, expect, it } from 'vitest';
import { loadCatalogs } from '../../../src/catalog/load-catalog.js';
import { parseDefinition, type WorkflowDefinition } from '../../../src/definition/definition.js';
import { loadSeedWorkflows } from '../../../src/definition/seed-workflows.js';
import { codeExecutor, randomSeedFor } from '../../../src/executors/code.js';
import { planNextStep, type PlannedStep } from '../../../src/planner/plan-next-step.js';
import type { CodeRunner, CodeRunRequest } from '../../../src/ports/code-runner.js';
import { decideRetry, retryPolicy } from '../../../src/retry/retry-policy.js';
import { lintDefinition } from '../../../src/validate/lint-definition.js';
import { validateDefinition } from '../../../src/validate/validate-definition.js';
import { resolveParams } from '../../../src/templates/resolve.js';
import { readPackJson } from '../../support/pack-data.js';

const packRaw = readPackJson('node_catalog.json');
const on = loadCatalogs(packRaw, { extension: true });
const off = loadCatalogs(packRaw, { extension: false });

const codeParams = {
  language: 'typescript',
  source: 'return { total: (input.items as number[]).length };',
  input: { items: '{{trigger.body.items}}', note: 'literal {{trigger.body.note}}' },
  output_schema: {
    type: 'object',
    properties: { total: { type: 'integer' } },
    required: ['total'],
  },
};

function definition(params: Record<string, unknown> = codeParams): WorkflowDefinition {
  const parsed = parseDefinition({
    id: 'wf_code',
    name: 'Code',
    trigger: { type: 'manual' },
    entry: 'count',
    limits: { max_steps: 5 },
    nodes: [{ id: 'count', type: 'code', params, next: null }],
  });
  if (!parsed.ok) throw new Error(JSON.stringify(parsed.issues));
  return parsed.definition;
}

function errorsOf(def: WorkflowDefinition, options: Parameters<typeof validateDefinition>[2]) {
  const result = validateDefinition(def, on.pack, options);
  return result.ok ? [] : result.errors.map((e) => [e.code, e.path, e.message]);
}

function planned(): PlannedStep {
  const outcome = planNextStep({
    runId: 'run_7',
    definition: definition(),
    catalog: on.pack,
    extension: on.extension,
    stepsExecuted: 2,
    currentNodeId: 'count',
    openStep: null,
    scope: { trigger: { body: { items: [1, 2, 3], note: 'n' } }, nodes: {} },
    latestGate: null,
    stepCeiling: 100,
    lastSensitiveStepSeq: null,
  });
  if (outcome.kind !== 'step') throw new Error(outcome.kind);
  return outcome.planned;
}

function runner(reply: Awaited<ReturnType<CodeRunner['run']>>): {
  runner: CodeRunner;
  calls: CodeRunRequest[];
} {
  const calls: CodeRunRequest[] = [];
  return {
    calls,
    runner: {
      run(request) {
        calls.push(request);
        return Promise.resolve(reply);
      },
    },
  };
}

const ctx = { attempt: 1, signal: new AbortController().signal, runCreatedAtMs: 1_700_000_000_000 };

describe('code node in the catalog and at publish', () => {
  it('REQ-497: the extension catalog lists code as a non-side-effect node whose source is never templated', () => {
    const spec = on.extension?.node('code');
    expect(spec).toMatchObject({ sideEffect: false, requiresApproval: false });
    expect(spec?.templatableParams).toEqual(['input']);
    expect(spec?.requiredParams).toEqual(['language', 'source', 'input', 'output_schema']);
  });

  it('REQ-497: publish accepts a code node only with the extension catalog loaded', () => {
    expect(errorsOf(definition(), { extension: on.extension })).toEqual([]);
    expect(errorsOf(definition(), {}).map((e) => e[0])).toEqual(['invalid_node_type']);
    expect(off.extension).toBeNull();
  });

  it('REQ-497: publish refuses an oversized source, a source the sandbox cannot compile or that went unchecked, and a bad output_schema', () => {
    const big = definition({ ...codeParams, source: `return 1;${' '.repeat(64 * 1024)}` });
    expect(errorsOf(big, { extension: on.extension })[0]).toEqual([
      'invalid_param_type',
      'nodes.0.params.source',
      'param "source" must be at most 64 KB',
    ]);
    const syntax = errorsOf(definition(), {
      extension: on.extension,
      codeSyntax: (source, language) => ({
        kind: 'syntax',
        message: `${language} ${String(source.length)} chars`,
      }),
    });
    expect(syntax[0]?.[0]).toBe('invalid_param_type');
    expect(syntax[0]?.[2]).toMatch(/^source does not compile: typescript/);
    // A source the caller couldn't check is refused in the caller's words, never as a compile error.
    const unchecked = errorsOf(definition(), {
      extension: on.extension,
      codeSyntax: () => ({ kind: 'unchecked', message: 'the code check could not run' }),
    });
    expect(unchecked[0]).toEqual([
      'invalid_param_type',
      'nodes.0.params.source',
      'the code check could not run',
    ]);
    const schema = definition({ ...codeParams, output_schema: { type: 'nope' } });
    expect(errorsOf(schema, { extension: on.extension }).map((e) => e[0])).toEqual([
      'invalid_output_schema',
    ]);
  });

  it('REQ-497: a template in input must resolve; one in source is just text', () => {
    const def = definition({ ...codeParams, input: { x: '{{nodes.ghost.output}}' } });
    expect(errorsOf(def, { extension: on.extension }).map((e) => e[0])).toEqual([
      'dangling_reference',
    ]);
    const step = planned();
    expect(step.input['source']).toBe(codeParams.source);
  });
});

describe('code node in lint', () => {
  it('REQ-497: lint reads only a code step input, so a template in source or output_schema is just text', () => {
    // `later` runs after the code step, so reading it there is unresolvable wherever lint looks.
    const later = '{{nodes.later.output.delivered}}';
    const parsed = parseDefinition({
      id: 'wf_code_lint',
      name: 'Code lint',
      trigger: { type: 'manual' },
      entry: 'count',
      limits: { max_steps: 5 },
      nodes: [
        {
          id: 'count',
          type: 'code',
          params: {
            ...codeParams,
            source: `return { total: "${later}".length };`,
            input: { items: later },
            output_schema: { ...codeParams.output_schema, description: later },
          },
          next: 'later',
        },
        {
          id: 'later',
          type: 'notify',
          params: { channel: 'chat', to: '#x', message: 'm' },
          next: null,
        },
      ],
    });
    if (!parsed.ok) throw new Error(JSON.stringify(parsed.issues));
    const def = parsed.definition;
    const findings = lintDefinition(def, { catalog: on.pack, extension: on.extension });
    expect(findings.map((f) => [f.code, f.path])).toEqual([
      ['template_unresolvable', 'nodes.0.params.input'],
    ]);
  });
});

describe('code node in the planner', () => {
  it('REQ-497: plans a code step with its input resolved by path lookup and no key', () => {
    const step = planned();
    expect(step).toMatchObject({
      stepSeq: 3,
      nodeType: 'code',
      isSideEffect: false,
      idempotencyKey: null,
      input: { input: { items: [1, 2, 3], note: 'literal n' } },
    });
  });

  it('REQ-497: only a code step keeps a whole-string template typed; pack nodes still render text', () => {
    const scope = { trigger: { body: { items: [1, 2], n: 5 } }, nodes: {} };
    const spec = { templatableParams: ['body'] };
    const params = { body: { a: '{{trigger.body.items}}', b: 'n={{trigger.body.n}}' } };
    expect(resolveParams(params, spec, scope)).toEqual({
      ok: true,
      value: { body: { a: '[1,2]', b: 'n=5' } },
    });
    expect(resolveParams(params, spec, scope, {}, ['body'])).toEqual({
      ok: true,
      value: { body: { a: [1, 2], b: 'n=5' } },
    });
    const bad = resolveParams({ body: { a: '{{secrets.x}}' } }, spec, scope, {}, ['body']);
    expect(bad.ok).toBe(false);
  });

  it('REQ-497: a resumed code step is rebuilt with the same typed input, no key and the same seed', async () => {
    const outcome = planNextStep({
      runId: 'run_7',
      definition: definition(),
      catalog: on.pack,
      extension: on.extension,
      stepsExecuted: 3,
      currentNodeId: 'count',
      openStep: {
        stepSeq: 3,
        nodeId: 'count',
        nodeType: 'code',
        status: 'dispatching',
        idempotencyKey: null,
        attempt: 1,
      },
      scope: { trigger: { body: { items: [1, 2, 3], note: 'n' } }, nodes: {} },
      latestGate: null,
      stepCeiling: 100,
      lastSensitiveStepSeq: null,
    });
    if (outcome.kind !== 'resume') throw new Error(outcome.kind);
    expect(outcome.planned).toEqual(planned());
    const resumed = { ...outcome.planned, input: { ...outcome.planned.input, clock: 'seeded' } };
    const fake = runner({ ok: true, output: { total: 3 } });
    await codeExecutor({ runner: fake.runner }).execute(resumed, { ...ctx, attempt: 2 });
    expect(fake.calls[0]?.seed).toEqual({
      clock: ctx.runCreatedAtMs,
      random: randomSeedFor('run_7', 3),
    });
  });

  it('REQ-497: with the extension loaded, every pack seed validates and plans exactly as without it', () => {
    for (const seedDef of loadSeedWorkflows(readPackJson('seed_workflows.json'))) {
      expect(validateDefinition(seedDef, on.pack, { extension: on.extension }), seedDef.id).toEqual(
        validateDefinition(seedDef, off.pack),
      );
      const base = {
        runId: 'run_1',
        definition: seedDef,
        stepsExecuted: 0,
        currentNodeId: seedDef.entry,
        openStep: null,
        scope: { trigger: { body: {} }, nodes: {} },
        latestGate: null,
        stepCeiling: 100,
        lastSensitiveStepSeq: null,
      };
      expect(
        planNextStep({ ...base, catalog: on.pack, extension: on.extension }),
        seedDef.id,
      ).toEqual(planNextStep({ ...base, catalog: off.pack }));
    }
  });

  it('REQ-497: without the extension a code node is never planned', () => {
    expect(() =>
      planNextStep({
        runId: 'run_7',
        definition: definition(),
        catalog: off.pack,
        stepsExecuted: 0,
        currentNodeId: 'count',
        openStep: null,
        scope: { trigger: { body: {} }, nodes: {} },
        latestGate: null,
        stepCeiling: 100,
        lastSensitiveStepSeq: null,
      }),
    ).toThrow(/no runnable node/);
  });
});

describe('code executor', () => {
  it('REQ-497: runs the source on the resolved input and returns an output matching output_schema', async () => {
    const fake = runner({ ok: true, output: { total: 3 } });
    const result = await codeExecutor({ runner: fake.runner }).execute(planned(), ctx);
    expect(result).toEqual({ kind: 'succeeded', output: { total: 3 }, next: null });
    expect(fake.calls).toEqual([
      {
        source: codeParams.source,
        language: 'typescript',
        input: { items: [1, 2, 3], note: 'literal n' },
        seed: null,
      },
    ]);
  });

  it("REQ-765: the run's plan limits go to the runner as the step's time and memory", async () => {
    const fake = runner({ ok: true, output: { total: 3 } });
    await codeExecutor({ runner: fake.runner }).execute(planned(), {
      ...ctx,
      runtimeLimits: { code_step_time_ms: 250, code_step_memory_bytes: 8_388_608 },
    });
    await codeExecutor({ runner: fake.runner }).execute(planned(), {
      ...ctx,
      runtimeLimits: { extension_nodes: ['code'] },
    });
    expect(fake.calls[0]?.limits).toEqual({ timeMs: 250, memoryBytes: 8_388_608 });
    // A plan that sets neither leaves the request as it was, so the sandbox's defaults apply.
    expect(fake.calls[1]).not.toHaveProperty('limits');
  });

  it('REQ-497: an output that misses output_schema is a permanent code_error, with no repair call', async () => {
    const fake = runner({ ok: true, output: { total: 'three' } });
    const result = await codeExecutor({ runner: fake.runner }).execute(planned(), ctx);
    expect(result).toMatchObject({
      kind: 'failed',
      class: 'permanent',
      error: { code: 'code_error', body: { reason: 'output_schema' } },
    });
    expect(fake.calls).toHaveLength(1);
  });

  it('REQ-497: a sandbox failure is a permanent code_error carrying the reason and stack', async () => {
    const fake = runner({
      ok: false,
      reason: 'time_limit',
      message: 'The step ran past its 1000 ms limit',
      stack: null,
    });
    const result = await codeExecutor({ runner: fake.runner }).execute(planned(), ctx);
    expect(result).toEqual({
      kind: 'failed',
      class: 'permanent',
      error: {
        code: 'code_error',
        message: 'time_limit: The step ran past its 1000 ms limit',
        body: { reason: 'time_limit', stack: null },
      },
    });
    if (result.kind !== 'failed') throw new Error(result.kind);
    const policy = retryPolicy({ httpMaxRetries: 3, retryBaseMs: 100, retryCapMs: 1000 });
    // Even with the class misreported, the code alone stops a retry.
    expect(decideRetry({ ...result, class: 'transient' }, 1, policy)).toEqual({ kind: 'give_up' });
  });

  it('REQ-497: a seeded step gets the run clock and a seed from its own key, the same on every attempt', async () => {
    const step = planned();
    const seeded: PlannedStep = { ...step, input: { ...step.input, clock: 'seeded' } };
    const fake = runner({ ok: true, output: { total: 1 } });
    const exec = codeExecutor({ runner: fake.runner });
    await exec.execute(seeded, ctx);
    await exec.execute(seeded, { ...ctx, attempt: 2 });
    const seed = { clock: ctx.runCreatedAtMs, random: randomSeedFor('run_7', 3) };
    expect(fake.calls.map((c) => c.seed)).toEqual([seed, seed]);
    expect(randomSeedFor('run_7', 4)).not.toBe(seed.random);
  });

  it('REQ-497: a snapshot missing a param or holding a bad output_schema fails as code_error; a seeded run needs its clock', async () => {
    const step = planned();
    const exec = codeExecutor({ runner: runner({ ok: true, output: { total: 1 } }).runner });
    const noSource = await exec.execute({ ...step, input: { ...step.input, source: 7 } }, ctx);
    expect(noSource).toMatchObject({
      error: { code: 'code_error', body: { reason: 'invalid_step' } },
    });
    const badSchema = await exec.execute(
      { ...step, input: { ...step.input, output_schema: { type: 'nope' } } },
      ctx,
    );
    expect(badSchema).toMatchObject({
      error: { code: 'code_error', body: { reason: 'output_schema' } },
    });
    const seeded = { ...step, input: { ...step.input, clock: 'seeded' } };
    expect(await exec.execute(seeded, { attempt: 1, signal: ctx.signal })).toMatchObject({
      kind: 'failed',
      class: 'permanent',
      error: { code: 'code_error', body: { reason: 'invalid_step' } },
    });
  });

  it('REQ-497: a non-object output names the root in its schema error', async () => {
    const exec = codeExecutor({ runner: runner({ ok: true, output: 5 }).runner });
    const result = await exec.execute(planned(), ctx);
    expect(result).toMatchObject({ error: { code: 'code_error' } });
    if (result.kind !== 'failed') throw new Error(result.kind);
    expect(result.error.message).toMatch(/^output_schema: \(root\) must be object/);
  });
});

describe('extension lookups stay narrow', () => {
  it('REQ-497: with the extension loaded, an unknown type is still invalid_node_type, and a typed whole template must be a path', () => {
    const parsed = parseDefinition({
      id: 'wf_ghost',
      name: 'Ghost',
      trigger: { type: 'manual' },
      entry: 'g',
      limits: { max_steps: 5 },
      nodes: [{ id: 'g', type: 'ghost', params: {}, next: null }],
    });
    if (!parsed.ok) throw new Error('fixture');
    expect(errorsOf(parsed.definition, { extension: on.extension }).map((e) => e[0])).toEqual([
      'invalid_node_type',
    ]);
    const scope = { trigger: { body: {} }, nodes: {} };
    const r = resolveParams(
      { input: { a: '{{ not a path }}' } },
      { templatableParams: ['input'] },
      scope,
      {},
      ['input'],
    );
    if (r.ok) throw new Error('resolved');
    expect(r.error.message).toMatch(/not a path lookup/);
  });
});
