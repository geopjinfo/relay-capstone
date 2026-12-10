import type { PlannedStep } from '../planner/plan-next-step.js';
import { isUsableEmbedding, type Embedder } from '../ports/embedder.js';
import type { KnowledgePassage, KnowledgeSource } from '../ports/knowledge-source.js';
import { UpstreamError } from '../ports/side-effect-client.js';
import type { StepErrorCode, StepResult } from '../types.js';
import { nextOf, type ExecutionContext, type NodeExecutor } from './executor.js';
import { upstreamFailure } from './upstream-failure.js';

/** A knowledge base name, as the api accepts it at creation (REQ-475). */
export const KNOWLEDGE_BASE_NAME = /^[a-z0-9][a-z0-9_.-]{0,63}$/;
export const RETRIEVE_TOP_K_DEFAULT = 5;
export const RETRIEVE_TOP_K_MAX = 20;
/** A query past this is a whole document pasted in, not a question; it costs tokens for nothing. */
export const RETRIEVE_QUERY_MAX_CHARS = 8_000;

function fail(code: StepErrorCode, message: string): Extract<StepResult, { kind: 'failed' }> {
  return { kind: 'failed', class: 'permanent', error: { code, message } };
}

/** Why the params can't run, or null; publish runs the same checks on literal values. */
export function retrieveParamsProblem(
  input: Readonly<Record<string, unknown>>,
): { readonly param: string; readonly message: string } | null {
  const kb = input['knowledge_base'];
  if (typeof kb !== 'string' || !KNOWLEDGE_BASE_NAME.test(kb))
    return {
      param: 'knowledge_base',
      message:
        'knowledge_base is a base name: 1 to 64 lowercase letters, digits, _, . and -, starting with a letter or digit',
    };
  const topK = input['top_k'];
  if (
    topK !== undefined &&
    (typeof topK !== 'number' || !Number.isInteger(topK) || topK < 1 || topK > RETRIEVE_TOP_K_MAX)
  )
    return {
      param: 'top_k',
      message: `top_k is a whole number from 1 to ${String(RETRIEVE_TOP_K_MAX)}`,
    };
  const query = input['query'];
  if (typeof query !== 'string' || query.trim() === '')
    return { param: 'query', message: 'query is text that is not blank' };
  if (query.length > RETRIEVE_QUERY_MAX_CHARS)
    return {
      param: 'query',
      message: `query is at most ${RETRIEVE_QUERY_MAX_CHARS.toLocaleString('en-US')} characters`,
    };
  return null;
}

const isAbort = (err: unknown): boolean =>
  err instanceof DOMException && (err.name === 'AbortError' || err.name === 'TimeoutError');

const passageOf = (p: KnowledgePassage) => ({
  text: p.text,
  // Cosine similarity, 1 for the same direction; rounded so a trace doesn't show float noise.
  score: Math.round((1 - p.distance) * 1e6) / 1e6,
  document_id: p.documentId,
  chunk: p.chunk,
  title: p.title,
  source: p.source,
});

/**
 * Finds the passages of a workspace knowledge base nearest to a query (REQ-475, D-1665). A read:
 * no step key, retried like any read. The query is embedded with the worker's embedder, which
 * must be the model the base was filled with, then the k nearest chunks come back nearest first.
 */
export function retrieveExecutor(deps: {
  readonly knowledge: KnowledgeSource;
  readonly embedder: Embedder;
  /**
   * Multi mode with a real embeddings key (REQ-754 part two): the query is embedded only when the
   * org's plan grants the operator's key, and its tokens are booked. Absent in single mode.
   */
  readonly operatorKey?: {
    granted(workspaceId: string): Promise<boolean>;
    book(
      workspaceId: string,
      usage: {
        readonly knowledgeBase: string;
        readonly model: string;
        readonly promptTokens: number;
      },
    ): Promise<void>;
  };
}): NodeExecutor {
  return {
    type: 'retrieve',
    async execute(step: PlannedStep, ctx: ExecutionContext): Promise<StepResult> {
      const problem = retrieveParamsProblem(step.input);
      if (problem !== null) return fail('invalid_params', problem.message);
      const knowledgeBase = String(step.input['knowledge_base']);
      const query = String(step.input['query']);
      const k =
        typeof step.input['top_k'] === 'number' ? step.input['top_k'] : RETRIEVE_TOP_K_DEFAULT;
      if (ctx.workspaceId === undefined)
        return fail(
          'knowledge_base_unavailable',
          `knowledge base ${knowledgeBase}: the run has no workspace to read it from`,
        );
      const ref = { workspaceId: ctx.workspaceId, knowledgeBase };
      // A database failure goes up from here and below: the worker hands the lease back (SAD 9g).
      // The model read and the search are two reads: a base removed and remade under another model
      // between them would be searched with this model's vector. Rare, and only scores suffer.
      const model = await deps.knowledge.model(ref);
      if (model === null)
        return fail(
          'knowledge_base_unavailable',
          `knowledge base ${knowledgeBase} does not exist in this workspace`,
        );
      if (model !== deps.embedder.model)
        return fail(
          'knowledge_base_unavailable',
          `knowledge base ${knowledgeBase} was filled with ${model}, and this worker embeds with ${deps.embedder.model}; vectors from two models don't compare`,
        );
      if (deps.operatorKey !== undefined && !(await deps.operatorKey.granted(ctx.workspaceId)))
        return fail(
          'ai_key_required',
          "embedding the query runs on the operator's embeddings key, and this org's plan doesn't include it; ask the operator to grant operator_ai_key",
        );
      let vector: number[] | undefined;
      let promptTokens = 0;
      try {
        [vector] = await deps.embedder.embed([query], ctx.signal, (tokens) => {
          promptTokens += tokens;
        });
      } catch (err) {
        if (err instanceof UpstreamError) return upstreamFailure(err);
        // The step's own deadline or a lease loss: nothing was read, so a retry is safe.
        if (isAbort(err))
          return {
            kind: 'failed',
            class: 'transient',
            error: { code: 'upstream_timeout', message: 'embedding the query timed out' },
          };
        throw err;
      } finally {
        // An answered query was spent, whatever the step makes of it.
        if (deps.operatorKey !== undefined && promptTokens > 0)
          await deps.operatorKey.book(ctx.workspaceId, {
            knowledgeBase,
            model: deps.embedder.model,
            promptTokens,
          });
      }
      if (vector === undefined || !isUsableEmbedding(vector))
        return fail(
          'upstream_invalid_response',
          'the embeddings provider returned no usable vector for the query',
        );
      const passages = await deps.knowledge.nearest(ref, vector, k);
      return {
        kind: 'succeeded',
        output: { passages: passages.map(passageOf), count: passages.length },
        next: nextOf(step),
      };
    },
  };
}
