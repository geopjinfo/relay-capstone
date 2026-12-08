import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import { WorkflowDefinition as DefinitionSchema } from '@relay/contract';
import {
  loadCatalog,
  UpstreamError,
  type AiRequest,
  type AiResponse,
  type WorkflowDefinition,
} from '@relay/engine';
import {
  DEFAULT_BUDGET,
  LiveModelRefusal,
  simulate,
  type LiveModel,
  type SimulationEvent,
} from '../../src/simulator.js';

const readPack = (name: string): unknown =>
  JSON.parse(readFileSync(new URL(`../../../../pack/data/${name}`, import.meta.url), 'utf8'));

const catalog = loadCatalog(readPack('node_catalog.json'));

function triage(): WorkflowDefinition {
  const file = readPack('seed_workflows.json');
  if (typeof file !== 'object' || file === null || !('workflows' in file)) throw new Error('seeds');
  const list: unknown = file.workflows;
  if (!Array.isArray(list)) throw new Error('seeds');
  const found: unknown = list.find(
    (w: unknown) =>
      typeof w === 'object' && w !== null && 'id' in w && w.id === 'wf_support_triage',
  );
  return DefinitionSchema.parse(found);
}

const TICKET = { message: 'Please refund me', order_id: 'ord_2001', customer_email: 'a@b.test' };
const ANSWER = { category: 'refund_request', priority: 'high', summary: 'wants a refund' };

const answer = (text: string): AiResponse => ({
  text,
  usage: { prompt: 120, completion: 20 },
  model: 'gpt-4.1-mini-2025-04-14',
  finishReason: 'stop',
});

function liveModel(
  maxCalls: number,
  reply: (nodeId: string, request: AiRequest) => Promise<AiResponse>,
) {
  const complete = vi.fn<(nodeId: string, request: AiRequest) => Promise<AiResponse>>(reply);
  const live: LiveModel = { maxCalls, complete };
  return { live, complete };
}

const run = (live: LiveModel, definition = triage()) =>
  simulate(
    catalog,
    // The fixture says low priority; a live simulation must not use it.
    {
      definition,
      triggerBody: TICKET,
      ai: { classify: { answer: { ...ANSWER, priority: 'low' } } },
    },
    DEFAULT_BUDGET,
    Date.now,
    undefined,
    undefined,
    null,
    live,
  );

const steps = (events: readonly SimulationEvent[]) =>
  events.filter((e): e is Extract<SimulationEvent, { type: 'step' }> => e.type === 'step');

describe('simulate with the real model (REQ-338)', () => {
  it("REQ-338: an ai step calls the live model with its node id and the engine's own messages; fixtures are ignored", async () => {
    const { live, complete } = liveModel(10, () => Promise.resolve(answer(JSON.stringify(ANSWER))));
    const events = await run(live);
    const classify = steps(events)[0];
    expect(classify).toMatchObject({ node_id: 'classify', status: 'succeeded', output: ANSWER });
    expect(classify?.ai_calls).toEqual([
      expect.objectContaining({ modelReturned: 'gpt-4.1-mini-2025-04-14', call: 1 }),
    ]);
    expect(complete).toHaveBeenCalledTimes(1);
    const [nodeId, request] = complete.mock.calls[0] ?? [];
    expect(nodeId).toBe('classify');
    expect(request).toMatchObject({ temperature: 0, callPhase: 'first' });
    // The rest of the run stays simulated.
    expect(steps(events).map((s) => s.status)).toEqual([
      'succeeded',
      'succeeded',
      'succeeded',
      'succeeded',
      'succeeded',
    ]);
  });

  it('REQ-338: a reply that fails output_schema gets its one repair through the live model', async () => {
    const replies = ['not json', JSON.stringify(ANSWER)];
    const { live, complete } = liveModel(10, () => Promise.resolve(answer(replies.shift() ?? '')));
    const classify = steps(await run(live))[0];
    expect(classify?.status).toBe('succeeded');
    expect(complete.mock.calls.map(([, r]) => r.callPhase)).toEqual(['first', 'repair']);
  });

  it('REQ-338: retries spend the call cap, and a step that might not fit fails ai_budget_exceeded without a call', async () => {
    const { live, complete } = liveModel(3, () =>
      Promise.reject(
        new UpstreamError('upstream_http', 'transient', 'gateway answered 502', { status: 502 }),
      ),
    );
    const tried = steps(await run(live)).filter((s) => s.node_id === 'classify');
    // Two attempts of one call each; the third would need room for a repair and is refused.
    expect(complete).toHaveBeenCalledTimes(2);
    expect(tried.at(-1)).toMatchObject({
      status: 'failed',
      error: {
        code: 'ai_budget_exceeded',
        message: 'the simulation has used 2 of its 3 live model calls',
      },
    });
  });

  it('REQ-338: a refused call fails the step with its code, once, with no retry', async () => {
    const { live, complete } = liveModel(10, () =>
      Promise.reject(new LiveModelRefusal('ai_run_key_missing', 'the workspace has no run key')),
    );
    const tried = steps(await run(live)).filter((s) => s.node_id === 'classify');
    expect(tried).toMatchObject([
      {
        status: 'failed',
        error: { code: 'ai_run_key_missing', message: 'the workspace has no run key' },
      },
    ]);
    expect(complete).toHaveBeenCalledTimes(1);
  });

  it('REQ-338: a call answered without reaching the model leaves the cap alone', async () => {
    const complete = vi.fn<(nodeId: string, request: AiRequest) => Promise<AiResponse>>(() =>
      Promise.reject(
        new UpstreamError('upstream_network', 'transient', 'the default route could not be read'),
      ),
    );
    // Every call so far was answered before it went out, as the api reports it.
    const live: LiveModel = {
      maxCalls: 3,
      complete,
      unsentCalls: () => complete.mock.calls.length,
    };
    const tried = steps(await run(live)).filter((s) => s.node_id === 'classify');
    expect(complete.mock.calls.length).toBeGreaterThan(2);
    expect(tried.at(-1)).toMatchObject({ status: 'failed', error: { code: 'upstream_network' } });
  });
});
