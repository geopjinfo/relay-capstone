import { describe, expect, it } from 'vitest';
import { loadCatalogs } from '../../../src/catalog/load-catalog.js';
import { parseDefinition } from '../../../src/definition/definition.js';
import { retrieveExecutor } from '../../../src/executors/retrieve.js';
import { requiredFeatures } from '../../../src/features/engine-features.js';
import { DatabaseFailureError } from '../../../src/lease.js';
import { planNextStep, type PlannedStep } from '../../../src/planner/plan-next-step.js';
import type { Embedder } from '../../../src/ports/embedder.js';
import type {
  KnowledgePassage,
  KnowledgeRef,
  KnowledgeSource,
} from '../../../src/ports/knowledge-source.js';
import { UpstreamError } from '../../../src/ports/side-effect-client.js';
import { createMockEmbedder, mockEmbed } from '../../../src/retrieval/mock-embedder.js';
import { validateDefinition } from '../../../src/validate/validate-definition.js';
import { readPackJson } from '../../support/pack-data.js';

const { pack, extension } = loadCatalogs(readPackJson('node_catalog.json'), { extension: true });
const ctx = { attempt: 1, signal: new AbortController().signal, workspaceId: 'ws_1' };
const mock = createMockEmbedder();

const passage = (n: number, distance: number): KnowledgePassage => ({
  documentId: String(10 + n),
  chunk: n,
  text: `passage ${String(n)}`,
  title: 'Handbook',
  source: n === 0 ? 'handbook.md' : null,
  distance,
});

class FakeKnowledge implements KnowledgeSource {
  readonly searches: { ref: KnowledgeRef; vector: readonly number[]; k: number }[] = [];
  constructor(
    private readonly models: Readonly<Record<string, string>>,
    private readonly found: readonly KnowledgePassage[] = [passage(0, 0.1), passage(1, 0.35)],
    private readonly broken = false,
  ) {}
  model(ref: KnowledgeRef): Promise<string | null> {
    if (this.broken) return Promise.reject(new DatabaseFailureError('database failure: gone'));
    return Promise.resolve(this.models[`${ref.workspaceId}/${ref.knowledgeBase}`] ?? null);
  }
  nearest(ref: KnowledgeRef, vector: readonly number[], k: number): Promise<KnowledgePassage[]> {
    this.searches.push({ ref, vector, k });
    return Promise.resolve(this.found.slice(0, k));
  }
}

const knowledge = () => new FakeKnowledge({ 'ws_1/handbook': mock.model });

function planned(params: Record<string, unknown>, body: unknown = {}): PlannedStep {
  const parsed = parseDefinition({
    id: 'wf_retrieve',
    name: 'Retrieve',
    trigger: { type: 'manual' },
    entry: 'find',
    limits: { max_steps: 5 },
    nodes: [{ id: 'find', type: 'retrieve', params, next: null }],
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
    scope: { trigger: { body }, nodes: {} },
    stepCeiling: 1000,
    latestGate: null,
    lastSensitiveStepSeq: null,
  });
  if (outcome.kind !== 'step') throw new Error(outcome.kind);
  return outcome.planned;
}

const params = { knowledge_base: 'handbook', query: '{{trigger.body.question}}' };

describe('retrieve step (REQ-475)', () => {
  it('REQ-475: a retrieve step is a read with no step key, and a run with one needs retrieve_step', () => {
    const step = planned(params, { question: 'how long do refunds take' });
    expect(step.idempotencyKey).toBeNull();
    expect(step.input['query']).toBe('how long do refunds take');
    expect(
      requiredFeatures({
        snapshot: { trigger: { type: 'manual' }, nodes: [{ type: 'retrieve', params }] },
      }),
    ).toEqual(['retrieve_step']);
  });

  it('REQ-475: embeds the rendered query and returns the nearest passages with scores and source ids', async () => {
    const kb = knowledge();
    const result = await retrieveExecutor({ knowledge: kb, embedder: mock }).execute(
      planned(params, { question: 'how long do refunds take' }),
      ctx,
    );
    expect(result).toEqual({
      kind: 'succeeded',
      output: {
        passages: [
          {
            text: 'passage 0',
            score: 0.9,
            document_id: '10',
            chunk: 0,
            title: 'Handbook',
            source: 'handbook.md',
          },
          {
            text: 'passage 1',
            score: 0.65,
            document_id: '11',
            chunk: 1,
            title: 'Handbook',
            source: null,
          },
        ],
        count: 2,
      },
      next: null,
    });
    // The run's workspace scopes the read, and the default k is 5.
    expect(kb.searches).toEqual([
      {
        ref: { workspaceId: 'ws_1', knowledgeBase: 'handbook' },
        vector: mockEmbed('how long do refunds take'),
        k: 5,
      },
    ]);
  });

  it('REQ-475: top_k sets how many come back, and an empty base succeeds with count 0', async () => {
    const kb = knowledge();
    await retrieveExecutor({ knowledge: kb, embedder: mock }).execute(
      planned({ ...params, query: 'refunds', top_k: 1 }),
      ctx,
    );
    expect(kb.searches[0]?.k).toBe(1);
    const empty = new FakeKnowledge({ 'ws_1/handbook': mock.model }, []);
    const result = await retrieveExecutor({ knowledge: empty, embedder: mock }).execute(
      planned({ ...params, query: 'refunds' }),
      ctx,
    );
    expect(result).toMatchObject({ kind: 'succeeded', output: { passages: [], count: 0 } });
  });

  it('REQ-475: a missing base, another workspace, another model or no workspace fails for good with knowledge_base_unavailable', async () => {
    const run = (kb: KnowledgeSource, c: typeof ctx | Omit<typeof ctx, 'workspaceId'> = ctx) =>
      retrieveExecutor({ knowledge: kb, embedder: mock }).execute(
        planned({ ...params, query: 'refunds' }),
        c,
      );
    for (const result of [
      await run(new FakeKnowledge({})),
      await run(new FakeKnowledge({ 'ws_2/handbook': mock.model })),
      await run(new FakeKnowledge({ 'ws_1/handbook': 'text-embedding-3-small' })),
      await run(knowledge(), { attempt: 1, signal: ctx.signal }),
    ])
      expect(result).toMatchObject({
        kind: 'failed',
        class: 'permanent',
        error: { code: 'knowledge_base_unavailable' },
      });
    const other = await run(new FakeKnowledge({ 'ws_1/handbook': 'text-embedding-3-small' }));
    expect(other.kind === 'failed' && other.error.message).toMatch(
      /filled with text-embedding-3-small.*embeds with relay-mock-embed-1536/,
    );
  });

  it('REQ-475: a rendered query that is blank or too long, or a bad name or top_k, fails as invalid_params before any read', async () => {
    const kb = knowledge();
    for (const p of [
      { ...params, query: '   ' },
      { ...params, query: 'x'.repeat(8_001) },
      { ...params, query: 'ok', top_k: 0 },
      { ...params, query: 'ok', top_k: 21 },
      { ...params, query: 'ok', top_k: 2.5 },
      { ...params, query: 'ok', knowledge_base: 'Not A Name' },
    ]) {
      const result = await retrieveExecutor({ knowledge: kb, embedder: mock }).execute(
        planned(p),
        ctx,
      );
      expect(result, JSON.stringify(p).slice(0, 60)).toMatchObject({
        kind: 'failed',
        class: 'permanent',
        error: { code: 'invalid_params' },
      });
    }
    expect(kb.searches).toEqual([]);
  });

  it("REQ-475: a provider error keeps its class, a timeout is transient, and a vector that can't be searched is refused", async () => {
    const failing = (fail: () => Promise<number[][]>): Embedder => ({
      model: mock.model,
      embed: fail,
    });
    const run = (embedder: Embedder) =>
      retrieveExecutor({ knowledge: knowledge(), embedder }).execute(
        planned({ ...params, query: 'refunds' }),
        ctx,
      );
    expect(
      await run(
        failing(() =>
          Promise.reject(new UpstreamError('upstream_http', 'transient', 'provider said 503')),
        ),
      ),
    ).toMatchObject({ kind: 'failed', class: 'transient', error: { code: 'upstream_http' } });
    expect(
      await run(
        failing(() =>
          Promise.reject(new UpstreamError('upstream_http', 'permanent', 'provider said 401')),
        ),
      ),
    ).toMatchObject({ kind: 'failed', class: 'permanent' });
    expect(
      await run(failing(() => Promise.reject(new DOMException('timed out', 'TimeoutError')))),
    ).toMatchObject({ kind: 'failed', class: 'transient', error: { code: 'upstream_timeout' } });
    for (const vectors of [[], [new Array<number>(1536).fill(0)], [[Number.NaN]]])
      expect(await run(failing(() => Promise.resolve(vectors)))).toMatchObject({
        kind: 'failed',
        class: 'permanent',
        error: { code: 'upstream_invalid_response' },
      });
    // Anything else is a bug and goes up.
    await expect(run(failing(() => Promise.reject(new TypeError('bug'))))).rejects.toThrow('bug');
  });

  it('REQ-475: a database failure goes up, so the worker hands the lease back', async () => {
    await expect(
      retrieveExecutor({
        knowledge: new FakeKnowledge({}, [], true),
        embedder: mock,
      }).execute(planned({ ...params, query: 'refunds' }), ctx),
    ).rejects.toBeInstanceOf(DatabaseFailureError);
  });
});

describe('retrieve publish checks (REQ-475)', () => {
  const errors = (p: Record<string, unknown>, knowledgeBases?: ReadonlyMap<string, boolean>) => {
    const parsed = parseDefinition({
      id: 'wf_retrieve',
      name: 'Retrieve',
      trigger: { type: 'manual' },
      entry: 'find',
      limits: { max_steps: 5 },
      nodes: [{ id: 'find', type: 'retrieve', params: p, next: null }],
    });
    if (!parsed.ok) throw new Error(JSON.stringify(parsed.issues));
    const res = validateDefinition(parsed.definition, pack, {
      extension,
      ...(knowledgeBases === undefined ? {} : { knowledgeBases }),
    });
    return res.ok ? [] : res.errors.map((e) => [e.code, e.path]);
  };

  it('REQ-475: publish accepts a literal base and a templated query, and checks literal values', () => {
    expect(errors(params)).toEqual([]);
    expect(errors({ ...params, top_k: 20 })).toEqual([]);
    expect(errors({ ...params, top_k: 21 })).toEqual([
      ['invalid_param_type', 'nodes.0.params.top_k'],
    ]);
    expect(errors({ ...params, knowledge_base: 'Bad Name' })).toEqual([
      ['invalid_param_type', 'nodes.0.params.knowledge_base'],
    ]);
    // A query of the wrong type is reported once, by the catalog's type check.
    expect(errors({ ...params, query: 5 })).toEqual([
      ['invalid_param_type', 'nodes.0.params.query'],
    ]);
    // A blank query is reported once, as missing.
    expect(errors({ ...params, query: ' ' })).toEqual([
      ['missing_required_param', 'nodes.0.params.query'],
    ]);
    expect(errors({ ...params, query: 'x'.repeat(8_001) })).toEqual([
      ['invalid_param_type', 'nodes.0.params.query'],
    ]);
    // The name is never a template: which base a run reads is fixed at publish.
    expect(
      errors({ ...params, knowledge_base: '{{trigger.body.kb}}' }).map(([c]) => c),
    ).not.toEqual([]);
    expect(errors({ query: 'x' })).toEqual([
      ['missing_required_param', 'nodes.0.params.knowledge_base'],
    ]);
  });

  it('REQ-475: publish refuses a base the workspace does not have, and skips names it did not read', () => {
    expect(errors(params, new Map([['handbook', false]]))).toEqual([
      ['invalid_knowledge_base', 'nodes.0.params.knowledge_base'],
    ]);
    expect(errors(params, new Map([['handbook', true]]))).toEqual([]);
    expect(errors(params, new Map())).toEqual([]);
  });
});
