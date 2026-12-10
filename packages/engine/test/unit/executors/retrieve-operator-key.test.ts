import { describe, expect, it } from 'vitest';
import { loadCatalogs } from '../../../src/catalog/load-catalog.js';
import { parseDefinition } from '../../../src/definition/definition.js';
import { retrieveExecutor } from '../../../src/executors/retrieve.js';
import { planNextStep, type PlannedStep } from '../../../src/planner/plan-next-step.js';
import type { Embedder } from '../../../src/ports/embedder.js';
import type { KnowledgeSource } from '../../../src/ports/knowledge-source.js';
import { createMockEmbedder } from '../../../src/retrieval/mock-embedder.js';
import { readPackJson } from '../../support/pack-data.js';

// REQ-754 part two (D-2235): in multi mode a retrieve step embeds its query on the operator's
// embeddings key only when the org's plan grants it, and books the tokens the provider charged.

const { pack, extension } = loadCatalogs(readPackJson('node_catalog.json'), { extension: true });
const ctx = { attempt: 1, signal: new AbortController().signal, workspaceId: 'ws_1' };
const mock = createMockEmbedder();

// The mock's vectors, with a provider's charge of 7 tokens a query.
const charging: Embedder = {
  model: mock.model,
  async embed(texts, signal, onUsage) {
    const out = await mock.embed(texts, signal);
    onUsage?.(7);
    return out;
  },
};

const knowledge: KnowledgeSource = {
  model: () => Promise.resolve(mock.model),
  nearest: () => Promise.resolve([]),
};

function planned(): PlannedStep {
  const parsed = parseDefinition({
    id: 'wf_retrieve',
    name: 'Retrieve',
    trigger: { type: 'manual' },
    entry: 'find',
    limits: { max_steps: 5 },
    nodes: [
      {
        id: 'find',
        type: 'retrieve',
        params: { knowledge_base: 'handbook', query: 'refunds' },
        next: null,
      },
    ],
  });
  if (!parsed.ok) throw new Error(JSON.stringify(parsed.issues));
  const outcome = planNextStep({
    runId: 'run_1',
    definition: parsed.definition,
    catalog: pack,
    extension,
    stepsExecuted: 0,
    currentNodeId: 'find',
    openStep: null,
    scope: { trigger: { body: {} }, nodes: {} },
    stepCeiling: 1000,
    latestGate: null,
    lastSensitiveStepSeq: null,
  });
  if (outcome.kind !== 'step') throw new Error(outcome.kind);
  return outcome.planned;
}

function gate(granted: boolean) {
  const booked: unknown[] = [];
  return {
    booked,
    operatorKey: {
      granted: () => Promise.resolve(granted),
      book: (workspaceId: string, usage: unknown) => {
        booked.push({ workspaceId, usage });
        return Promise.resolve();
      },
    },
  };
}

describe('retrieve step and the operator key (REQ-754 part two)', () => {
  it('REQ-754: without the grant the query is not embedded and the step fails ai_key_required', async () => {
    let embedded = 0;
    const counting: Embedder = {
      model: mock.model,
      embed: (texts, signal) => {
        embedded += 1;
        return mock.embed(texts, signal);
      },
    };
    const g = gate(false);
    const ex = retrieveExecutor({ knowledge, embedder: counting, operatorKey: g.operatorKey });
    const result = await ex.execute(planned(), ctx);
    expect(result).toMatchObject({
      kind: 'failed',
      class: 'permanent',
      error: { code: 'ai_key_required' },
    });
    expect(embedded).toBe(0);
    expect(g.booked).toEqual([]);
  });

  it("REQ-754: on a granted plan the query's tokens are booked to the run's workspace", async () => {
    const g = gate(true);
    const ex = retrieveExecutor({ knowledge, embedder: charging, operatorKey: g.operatorKey });
    expect((await ex.execute(planned(), ctx)).kind).toBe('succeeded');
    expect(g.booked).toEqual([
      {
        workspaceId: 'ws_1',
        usage: { knowledgeBase: 'handbook', model: mock.model, promptTokens: 7 },
      },
    ]);
  });

  it('REQ-754: single mode passes no gate, so the step embeds and books nothing as before', async () => {
    const ex = retrieveExecutor({ knowledge, embedder: charging });
    expect((await ex.execute(planned(), ctx)).kind).toBe('succeeded');
  });
});
