import { describe, expect, it } from 'vitest';
import { loadCatalog } from '../../../src/catalog/load-catalog.js';
import type { WorkflowDefinition } from '../../../src/definition/definition.js';
import { aiExecutor, routeVersionOf } from '../../../src/executors/ai.js';
import { requiredFeatures } from '../../../src/features/engine-features.js';
import type { PlannedStep } from '../../../src/planner/plan-next-step.js';
import type { AiProvider, AiRequest, AiResponse } from '../../../src/ports/ai-provider.js';
import { validateDefinition } from '../../../src/validate/validate-definition.js';
import { readPackJson } from '../../support/pack-data.js';

const catalog = loadCatalog(readPackJson('node_catalog.json'));
const schema = {
  type: 'object',
  properties: { category: { type: 'string', enum: ['refund', 'question'] } },
  required: ['category'],
  additionalProperties: false,
};

function workflow(aiRoutes?: Record<string, string>): WorkflowDefinition {
  return {
    id: 'wf_routed',
    name: 'Routed',
    trigger: { type: 'manual' },
    entry: 'triage',
    limits: { max_steps: 5 },
    ...(aiRoutes === undefined ? {} : { ai_routes: aiRoutes }),
    nodes: [
      {
        id: 'triage',
        type: 'ai',
        params: { prompt: 'Sort {{trigger.body.text}}', output_schema: schema },
        next: 'tell',
      },
      { id: 'tell', type: 'notify', params: { channel: 'chat', to: '#t', message: 'done' } },
    ],
  };
}

/** Answers from a script, one per call, and records every request. */
class Scripted implements AiProvider {
  readonly requests: AiRequest[] = [];
  constructor(private readonly replies: { text: string; version?: string }[]) {}
  complete(req: AiRequest): Promise<AiResponse> {
    this.requests.push(req);
    const reply = this.replies.shift() ?? { text: '{}' };
    return Promise.resolve({
      text: reply.text,
      usage: { prompt: 3, completion: 2 },
      model: 'vendor/chat',
      finishReason: 'stop',
      ...(reply.version === undefined ? {} : { meta: { 'x-prism-route-version': reply.version } }),
    });
  }
}

const step: PlannedStep = {
  runId: 'run_routed',
  stepSeq: 1,
  node: workflow().nodes[0] ?? { id: 'triage', type: 'ai' },
  nodeType: 'ai',
  spec: catalog.node('ai'),
  isSideEffect: false,
  idempotencyKey: null,
  input: { prompt: 'Sort this', output_schema: schema },
};
const ctx = { attempt: 1, signal: new AbortController().signal };
const deps = { model: 'relay-default', maxTokens: 100, timeoutMs: 5_000 };

describe('ai routes in the definition (REQ-416 part three)', () => {
  it('REQ-416: ai_routes is refused without RELAY_PROVIDER_CONNECTIONS and accepted with it', () => {
    const def = workflow({ triage: 'smart' });
    expect(validateDefinition(def, catalog)).toMatchObject({
      ok: false,
      errors: [{ code: 'invalid_ai_routes', path: 'ai_routes' }],
    });
    expect(validateDefinition(def, catalog, { aiRoutes: true }).ok).toBe(true);
    expect(validateDefinition(workflow(), catalog).ok).toBe(true);
  });

  it('REQ-416: each entry must name an ai node and a route name the gateway accepts, at most 100', () => {
    const res = validateDefinition(
      workflow({ tell: 'smart', triage: 'Bad Name', ghost: 'smart' }),
      catalog,
      { aiRoutes: true },
    );
    expect(res).toMatchObject({
      ok: false,
      errors: [
        { code: 'invalid_ai_routes', path: 'ai_routes.tell' },
        { code: 'invalid_ai_routes', path: 'ai_routes.triage' },
        { code: 'invalid_ai_routes', path: 'ai_routes.ghost' },
      ],
    });
    const many = Object.fromEntries(
      Array.from({ length: 101 }, (_, i) => [`n${String(i)}`, 'smart']),
    );
    expect(validateDefinition(workflow(many), catalog, { aiRoutes: true })).toMatchObject({
      ok: false,
      errors: [{ code: 'invalid_ai_routes', path: 'ai_routes' }],
    });
  });

  it('REQ-416: a run whose snapshot routes an ai node needs the ai_routes feature; an empty block needs nothing', () => {
    expect(requiredFeatures({ snapshot: workflow({ triage: 'smart' }) })).toContain('ai_routes');
    expect(requiredFeatures({ snapshot: workflow({}) })).not.toContain('ai_routes');
    expect(requiredFeatures({ snapshot: workflow() })).not.toContain('ai_routes');
  });
});

describe('routed ai calls (REQ-416 part three)', () => {
  it('REQ-416: a routed step sends the route and run key, and its repair call the version the first answer named', async () => {
    const provider = new Scripted([
      { text: 'not json', version: '7' },
      { text: '{"category":"refund"}', version: '7' },
    ]);
    const result = await aiExecutor({ provider, ...deps }).execute(step, {
      ...ctx,
      aiRoute: { name: 'smart', apiKey: 'prk_test' },
    });
    expect(result.kind).toBe('succeeded');
    expect(provider.requests.map((r) => [r.model, r.route])).toEqual([
      ['smart', { name: 'smart', apiKey: 'prk_test' }],
      ['smart', { name: 'smart', apiKey: 'prk_test', version: 7 }],
    ]);
    if (result.kind !== 'succeeded') return;
    expect(result.attempts?.map((a) => (a.kind === 'ai_call' ? a.modelRequested : a.kind))).toEqual(
      ['smart', 'smart'],
    );
    // The key goes to the provider only; nothing the step stores carries it.
    expect(JSON.stringify(result)).not.toContain('prk_test');
  });

  it('REQ-416: a pinned version goes on every call, and an unrouted step calls the configured model as before', async () => {
    const pinned = new Scripted([{ text: '{"category":"question"}', version: '3' }]);
    await aiExecutor({ provider: pinned, ...deps }).execute(step, {
      ...ctx,
      aiRoute: { name: 'smart', apiKey: 'prk_test', version: 3 },
    });
    expect(pinned.requests[0]?.route).toEqual({ name: 'smart', apiKey: 'prk_test', version: 3 });

    const plain = new Scripted([{ text: '{"category":"question"}' }]);
    await aiExecutor({ provider: plain, ...deps }).execute(step, ctx);
    expect(plain.requests[0]?.model).toBe('relay-default');
    expect(plain.requests[0]).not.toHaveProperty('route');
  });

  it('REQ-416: only a well-formed version header is read', () => {
    expect(routeVersionOf({ 'x-prism-route-version': '12' })).toBe(12);
    for (const bad of ['0', '01', '12345', 'v1', '']) {
      expect(routeVersionOf({ 'x-prism-route-version': bad })).toBeUndefined();
    }
    expect(routeVersionOf(undefined)).toBeUndefined();
  });

  it('REQ-416: a routed step ignores its pinned per-node model and the allowlist; an unrouted one keeps them (D-1643)', async () => {
    const models = new Set(['relay-default', 'beta-large']);
    const pin = { triage: 'off-the-list' };
    const routedCall = new Scripted([{ text: '{"category":"refund"}', version: '1' }]);
    const routedRes = await aiExecutor({
      ...deps,
      provider: routedCall,
      allowedModels: models,
    }).execute(step, { ...ctx, nodeModels: pin, aiRoute: { name: 'smart', apiKey: 'prk_test' } });
    expect(routedRes.kind).toBe('succeeded');
    expect(routedCall.requests.map((r) => r.model)).toEqual(['smart']);

    const plain = new Scripted([{ text: '{"category":"refund"}' }]);
    const refused = await aiExecutor({ ...deps, provider: plain, allowedModels: models }).execute(
      step,
      { ...ctx, nodeModels: pin },
    );
    expect(refused).toMatchObject({ kind: 'failed', error: { code: 'ai_model_not_allowed' } });
    expect(plain.requests).toEqual([]);
    const chosen = new Scripted([{ text: '{"category":"refund"}' }]);
    await aiExecutor({ ...deps, provider: chosen, allowedModels: models }).execute(step, {
      ...ctx,
      nodeModels: { triage: 'beta-large' },
    });
    expect(chosen.requests.map((r) => r.model)).toEqual(['beta-large']);
  });
});
