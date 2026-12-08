import { describe, expect, it } from 'vitest';
import { aiExecutor } from '../../../src/executors/ai.js';
import {
  modelFor,
  modelNotAllowed,
  nodeModelKey,
  pinFor,
  type NodeModels,
} from '../../../src/executors/node-models.js';
import type { AiProvider, AiRequest, AiResponse } from '../../../src/ports/ai-provider.js';
import { CANNED_TRIAGE } from '../../../src/testing/fake-ai-provider.js';
import { plannedNode } from '../../support/plan.js';

const schema = {
  type: 'object',
  properties: { category: { type: 'string' } },
  required: ['category'],
};
const config = { model: 'alpha-small', maxTokens: 64, timeoutMs: 1_000 };
const signal = new AbortController().signal;
const ALLOWED = new Set(['alpha-small', 'beta-large']);

class RecordingProvider implements AiProvider {
  readonly requests: AiRequest[] = [];
  constructor(private readonly texts: readonly string[] = [CANNED_TRIAGE]) {}
  complete(request: AiRequest): Promise<AiResponse> {
    const text = this.texts[Math.min(this.requests.length, this.texts.length - 1)] ?? '';
    this.requests.push(request);
    return Promise.resolve({
      text,
      usage: { prompt: 3, completion: 2 },
      model: request.model,
      finishReason: 'stop',
    });
  }
}

const step = () =>
  plannedNode({ type: 'ai', params: { prompt: 'Classify', output_schema: schema }, next: null });

function models(byNode: Record<string, string>, allowed: readonly string[]): NodeModels {
  return { byNode: new Map(Object.entries(byNode)), allowed: new Set(allowed) };
}

describe('per-node model choice', () => {
  it('REQ-289: a node with a pinned choice asks for its model and records it on the call', async () => {
    const provider = new RecordingProvider();
    const ai = aiExecutor({ provider, ...config, allowedModels: ALLOWED });
    const result = await ai.execute(step(), {
      attempt: 1,
      signal,
      nodeModels: { n1: 'beta-large' },
    });
    expect(result.kind).toBe('succeeded');
    expect(provider.requests.map((r) => r.model)).toEqual(['beta-large']);
    if (result.kind !== 'succeeded') throw new Error(result.kind);
    expect(result.attempts?.[0]).toMatchObject({ modelRequested: 'beta-large' });
  });

  it('REQ-289: the repair call asks for the same pinned model, and both calls record it', async () => {
    const provider = new RecordingProvider(['not json', CANNED_TRIAGE]);
    const ai = aiExecutor({ provider, ...config, allowedModels: ALLOWED });
    const result = await ai.execute(step(), {
      attempt: 1,
      signal,
      nodeModels: { n1: 'beta-large' },
    });
    expect(result.kind).toBe('succeeded');
    expect(provider.requests.map((r) => r.model)).toEqual(['beta-large', 'beta-large']);
    if (result.kind !== 'succeeded') throw new Error(result.kind);
    expect(result.attempts?.map((a) => a.kind === 'ai_call' && a.modelRequested)).toEqual([
      'beta-large',
      'beta-large',
    ]);
  });

  it('REQ-289: a node with no pinned choice keeps the default model', async () => {
    const provider = new RecordingProvider();
    const ai = aiExecutor({ provider, ...config, allowedModels: ALLOWED });
    await ai.execute(step(), { attempt: 1, signal, nodeModels: { other: 'beta-large' } });
    expect(provider.requests.map((r) => r.model)).toEqual(['alpha-small']);
  });

  it('REQ-289: a pinned model no longer on the allowlist fails the step closed and calls nothing', async () => {
    const provider = new RecordingProvider();
    const ai = aiExecutor({ provider, ...config, allowedModels: new Set(['alpha-small']) });
    const result = await ai.execute(step(), {
      attempt: 1,
      signal,
      nodeModels: { n1: 'gamma-huge' },
    });
    expect(result).toEqual(modelNotAllowed('n1', 'gamma-huge'));
    expect(result).toEqual({
      kind: 'failed',
      class: 'permanent',
      error: {
        code: 'ai_model_not_allowed',
        message: "node n1 asks for model 'gamma-huge', which the provider config doesn't allow",
      },
    });
    expect(provider.requests).toEqual([]);
  });

  it("REQ-289: with choices on, a step without its run's pinned models is a wiring bug, not a default", async () => {
    const ai = aiExecutor({ provider: new RecordingProvider(), ...config, allowedModels: ALLOWED });
    await expect(ai.execute(step(), { attempt: 1, signal })).rejects.toThrow(/pinned models/);
  });

  it('REQ-289: without choices the request is exactly the default one, whatever the context holds', async () => {
    const plain = new RecordingProvider();
    const pinned = new RecordingProvider();
    const empty = new RecordingProvider();
    await aiExecutor({ provider: plain, ...config }).execute(step(), { attempt: 1, signal });
    // Flag off: a pin left on the run is ignored, so turning the feature off is a kill switch.
    await aiExecutor({ provider: pinned, ...config }).execute(step(), {
      attempt: 1,
      signal,
      nodeModels: { n1: 'beta-large' },
    });
    await aiExecutor({ provider: empty, ...config, allowedModels: ALLOWED }).execute(step(), {
      attempt: 1,
      signal,
      nodeModels: {},
    });
    expect(pinned.requests).toEqual(plain.requests);
    expect(empty.requests).toEqual(plain.requests);
  });

  it("REQ-289: pinFor keeps only the run's workflow's choices, keyed by node", () => {
    const m = models(
      {
        [nodeModelKey('wf_a', 'n1')]: 'beta-large',
        [nodeModelKey('wf_a', 'n2')]: 'alpha-small',
        [nodeModelKey('wf_ab', 'n3')]: 'beta-large',
        [nodeModelKey('wf_b', 'n1')]: 'beta-large',
      },
      ['alpha-small', 'beta-large'],
    );
    expect(nodeModelKey('wf_a', 'n2')).toBe('wf_a/n2');
    expect(pinFor(m, 'wf_a')).toEqual({ n1: 'beta-large', n2: 'alpha-small' });
    expect(pinFor(m, 'wf_c')).toEqual({});
  });

  it('REQ-289: modelFor resolves from the pin and checks the allowlist', () => {
    expect(modelFor(undefined, 'alpha-small', { n2: 'beta-large' }, 'n2')).toEqual({
      ok: true,
      model: 'alpha-small',
    });
    const allowed = new Set(['alpha-small']);
    expect(modelFor(allowed, 'alpha-small', { n2: 'beta-large' }, 'n1')).toEqual({
      ok: true,
      model: 'alpha-small',
    });
    expect(modelFor(allowed, 'alpha-small', { n2: 'beta-large' }, 'n2')).toEqual({
      ok: false,
      model: 'beta-large',
    });
  });
});
