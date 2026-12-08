import { describe, expect, it } from 'vitest';
import { loadCatalog } from '../../../src/catalog/load-catalog.js';
import type { WorkflowDefinition } from '../../../src/definition/definition.js';
import { parseDefinition } from '../../../src/definition/definition.js';
import { aiExecutor } from '../../../src/executors/ai.js';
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

function workflow(cache: boolean): WorkflowDefinition {
  return {
    id: 'wf_cached',
    name: 'Cached',
    trigger: { type: 'manual' },
    entry: 'triage',
    limits: { max_steps: 5 },
    ...(cache ? { ai_cache: true as const } : {}),
    nodes: [
      {
        id: 'triage',
        type: 'ai',
        params: { prompt: 'Sort {{trigger.body.text}}', output_schema: schema },
      },
    ],
  };
}

class Scripted implements AiProvider {
  readonly requests: AiRequest[] = [];
  constructor(private readonly replies: string[]) {}
  complete(req: AiRequest): Promise<AiResponse> {
    this.requests.push(req);
    return Promise.resolve({
      text: this.replies.shift() ?? '{}',
      usage: { prompt: 3, completion: 2 },
      model: 'vendor/chat',
      finishReason: 'stop',
    });
  }
}

const step: PlannedStep = {
  runId: 'run_cached',
  stepSeq: 1,
  node: workflow(false).nodes[0] ?? { id: 'triage', type: 'ai' },
  nodeType: 'ai',
  spec: catalog.node('ai'),
  isSideEffect: false,
  idempotencyKey: null,
  input: { prompt: 'Sort this', output_schema: schema },
};
const ctx = { attempt: 1, signal: new AbortController().signal };
const deps = { model: 'relay-default', maxTokens: 100, timeoutMs: 5_000 };

describe('exact-match cache opt-in (REQ-422 part one)', () => {
  it('REQ-422: ai_cache is refused without RELAY_AI_CACHE and accepted with it; only true parses', () => {
    expect(validateDefinition(workflow(true), catalog)).toMatchObject({
      ok: false,
      errors: [{ code: 'invalid_ai_cache', path: 'ai_cache' }],
    });
    expect(validateDefinition(workflow(true), catalog, { aiCache: true }).ok).toBe(true);
    expect(validateDefinition(workflow(false), catalog).ok).toBe(true);
    expect(parseDefinition({ ...workflow(false), ai_cache: false }).ok).toBe(false);
  });

  it('REQ-422: a run whose snapshot sets ai_cache needs the ai_cache feature', () => {
    expect(requiredFeatures({ snapshot: workflow(true) })).toContain('ai_cache');
    expect(requiredFeatures({ snapshot: workflow(false) })).not.toContain('ai_cache');
  });

  it('REQ-422: only the first call may be served from the cache, never the repair', async () => {
    const provider = new Scripted(['not json', '{"category":"refund"}']);
    const result = await aiExecutor({ provider, ...deps }).execute(step, {
      ...ctx,
      aiCache: true,
      workspaceId: 'ws_a',
    });
    expect(result.kind).toBe('succeeded');
    expect(provider.requests.map((r) => [r.callPhase, r.cacheAllowed, r.cacheScope])).toEqual([
      ['first', true, 'ws_a'],
      ['repair', undefined, undefined],
    ]);
    const plain = new Scripted(['{"category":"question"}']);
    await aiExecutor({ provider: plain, ...deps }).execute(step, ctx);
    expect(plain.requests[0]?.cacheAllowed).toBeUndefined();
  });
});
