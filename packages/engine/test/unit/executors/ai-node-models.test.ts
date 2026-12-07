import { describe, expect, it } from 'vitest';
import { aiExecutor } from '../../../src/executors/ai.js';
import { modelFor, nodeModelKey, type NodeModels } from '../../../src/executors/node-models.js';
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

class RecordingProvider implements AiProvider {
  readonly requests: AiRequest[] = [];
  complete(request: AiRequest): Promise<AiResponse> {
    this.requests.push(request);
    return Promise.resolve({
      text: CANNED_TRIAGE,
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
  it('REQ-289: a node with a choice asks for its model and records it on the call', async () => {
    const provider = new RecordingProvider();
    const ai = aiExecutor({
      provider,
      ...config,
      models: models({ 'wf_t/n1': 'beta-large' }, ['alpha-small', 'beta-large']),
    });
    const result = await ai.execute(step(), { attempt: 1, signal, workflowId: 'wf_t' });
    expect(result.kind).toBe('succeeded');
    expect(provider.requests.map((r) => r.model)).toEqual(['beta-large']);
    if (result.kind !== 'succeeded') throw new Error(result.kind);
    expect(result.attempts?.[0]).toMatchObject({ modelRequested: 'beta-large' });
  });

  it('REQ-289: a node with no choice, or in another workflow, keeps the default model', async () => {
    const provider = new RecordingProvider();
    const ai = aiExecutor({
      provider,
      ...config,
      models: models({ 'wf_other/n1': 'beta-large' }, ['alpha-small', 'beta-large']),
    });
    await ai.execute(step(), { attempt: 1, signal, workflowId: 'wf_t' });
    expect(provider.requests.map((r) => r.model)).toEqual(['alpha-small']);
  });

  it('REQ-289: a model outside the allowlist fails the step closed and calls nothing', async () => {
    const provider = new RecordingProvider();
    const ai = aiExecutor({
      provider,
      ...config,
      models: models({ 'wf_t/n1': 'gamma-huge' }, ['alpha-small']),
    });
    const result = await ai.execute(step(), { attempt: 1, signal, workflowId: 'wf_t' });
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

  it('REQ-289: with choices configured, a step without its workflow id is a wiring bug, not a default', async () => {
    const ai = aiExecutor({
      provider: new RecordingProvider(),
      ...config,
      models: models({ 'wf_t/n1': 'beta-large' }, ['alpha-small', 'beta-large']),
    });
    await expect(ai.execute(step(), { attempt: 1, signal })).rejects.toThrow(/workflow id/);
  });

  it('REQ-289: without choices the request is exactly the default one', async () => {
    const plain = new RecordingProvider();
    const empty = new RecordingProvider();
    await aiExecutor({ provider: plain, ...config }).execute(step(), { attempt: 1, signal });
    await aiExecutor({ provider: empty, ...config, models: models({}, ['alpha-small']) }).execute(
      step(),
      { attempt: 1, signal, workflowId: 'wf_t' },
    );
    expect(empty.requests).toEqual(plain.requests);
  });

  it('REQ-289: modelFor resolves by workflow and node and checks the allowlist', () => {
    const m = models({ [nodeModelKey('wf_a', 'n2')]: 'beta-large' }, ['alpha-small']);
    expect(nodeModelKey('wf_a', 'n2')).toBe('wf_a/n2');
    expect(modelFor(undefined, 'alpha-small', 'wf_a', 'n2')).toEqual({
      ok: true,
      model: 'alpha-small',
    });
    expect(modelFor(m, 'alpha-small', 'wf_a', 'n1')).toEqual({ ok: true, model: 'alpha-small' });
    expect(modelFor(m, 'alpha-small', 'wf_a', 'n2')).toEqual({ ok: false, model: 'beta-large' });
  });
});
