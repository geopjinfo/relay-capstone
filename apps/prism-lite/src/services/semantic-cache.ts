import { createHash } from 'node:crypto';
import { similarity, type Embedder } from '../domain/embedding/embedder.js';
import type { SemanticEntry, SemanticScope, SemanticStore } from '../domain/cache/semantic.js';
import type { GatewayLog } from '../domain/ports.js';

export interface SemanticCacheConfig {
  /** The lowest similarity served as a hit; picked on the calibration split (REQ-526). */
  readonly threshold: number;
  /** How many of a scope's newest entries a lookup compares. */
  readonly candidates: number;
}

/** What a call is looked up and stored under. */
export interface SemanticQuery {
  readonly scope: SemanticScope;
  readonly prompt: string;
  readonly promptHash: string;
}

export interface SemanticHit {
  readonly entry: SemanticEntry;
  readonly similarity: number;
  /** The same prompt once normalised, found without embedding. */
  readonly exact: boolean;
}

/** A miss's prompt vector, kept so the paid answer is stored without embedding again. */
export interface SemanticProbe {
  readonly query: SemanticQuery;
  readonly embedding: Float32Array;
}

export interface SemanticCache {
  /** The key, scope and prompt for a call, or undefined when its last message isn't the user's. */
  query(input: {
    readonly keyId: string;
    readonly alias: string;
    readonly maxTokens: number;
    readonly messages: readonly { readonly role?: string; readonly content: string }[];
    readonly body: Readonly<Record<string, unknown>>;
  }): SemanticQuery | undefined;
  /** A hit, or a miss with the probe to store under; a failure is a miss with no probe. */
  find(
    query: SemanticQuery,
    requestId: string,
  ): Promise<{ readonly hit?: SemanticHit; readonly probe?: SemanticProbe }>;
  /** Stores a paid answer; a failure is logged, never thrown. */
  keep(
    probe: SemanticProbe,
    answer: Omit<SemanticEntry, 'promptHash' | 'embedding'>,
    ttlMs: number,
  ): Promise<void>;
}

/** JSON with object keys sorted at every depth, so equal scopes hash equal. */
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (typeof value === 'object' && value !== null) {
    const entries = Object.entries(value)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonical(v)}`).join(',')}}`;
  }
  return value === undefined ? 'null' : JSON.stringify(value);
}

const sha256 = (text: string) => createHash('sha256').update(text).digest('hex');

/** Compatibility forms folded, lowercased, whitespace runs as one space, trimmed. */
export function normalizePrompt(text: string): string {
  return text.normalize('NFKC').toLowerCase().replace(/\s+/gu, ' ').trim();
}

export function createSemanticCache(
  config: SemanticCacheConfig,
  deps: {
    readonly store: SemanticStore;
    readonly embedder: Embedder;
    readonly log: GatewayLog;
    readonly now: () => number;
  },
): SemanticCache {
  return {
    query({ keyId, alias, maxTokens, messages, body }) {
      const last = messages.at(-1);
      if (last?.role !== 'user' || normalizePrompt(last.content) === '') return undefined;
      // Everything but the last user message must match: the same key, alias, limits, params
      // (temperature, response format, tools) and the same conversation up to it.
      const scopeHash = sha256(
        canonical({
          semantic: 1,
          keyId,
          alias,
          maxTokens,
          // Streamed or not, the answer is the same, so both kinds of call share entries.
          params: { ...body, messages: undefined, stream: undefined, stream_options: undefined },
          history: messages.slice(0, -1).map((m) => ({ role: m.role ?? null, content: m.content })),
        }),
      );
      return {
        scope: { keyId, scopeHash, embedModel: deps.embedder.model },
        prompt: last.content,
        promptHash: sha256(normalizePrompt(last.content)),
      };
    },

    async find(query, requestId) {
      const at = deps.now();
      try {
        const exact = await deps.store.exact(query.scope, query.promptHash);
        if (exact !== undefined) {
          deps.log.info(
            { request_id: requestId, exact: true, similarity: 1 },
            'semantic cache hit',
          );
          return { hit: { entry: exact, similarity: 1, exact: true } };
        }
        const [embedding, vectors] = await Promise.all([
          deps.embedder.embed(query.prompt),
          deps.store.vectors(query.scope, config.candidates),
        ]);
        let best: { readonly id: string; readonly similarity: number } | undefined;
        for (const row of vectors) {
          // A row of another width can't come from this model; skip it rather than fail the call.
          if (row.embedding.length !== embedding.length) continue;
          const score = similarity(embedding, row.embedding);
          if (score >= config.threshold && (best === undefined || score > best.similarity)) {
            best = { id: row.id, similarity: score };
          }
        }
        // The winner can expire or be purged between the two reads; that is a plain miss.
        const entry = best === undefined ? undefined : await deps.store.entry(query.scope, best.id);
        const hit: SemanticHit | undefined =
          best === undefined || entry === undefined
            ? undefined
            : { entry, similarity: best.similarity, exact: false };
        deps.log.info(
          {
            request_id: requestId,
            compared: vectors.length,
            similarity: hit?.similarity ?? null,
            lookup_ms: Math.max(0, Math.round(deps.now() - at)),
          },
          hit === undefined ? 'semantic cache miss' : 'semantic cache hit',
        );
        return hit === undefined ? { probe: { query, embedding } } : { hit };
      } catch (err) {
        // The cache is an optimisation: a failed read or embedding is a miss, never an outage.
        deps.log.warn({ err, request_id: requestId }, 'semantic cache lookup failed');
        return {};
      }
    },

    async keep(probe, answer, ttlMs) {
      try {
        await deps.store.put(
          probe.query.scope,
          { ...answer, promptHash: probe.query.promptHash, embedding: probe.embedding },
          ttlMs,
        );
      } catch (err) {
        deps.log.warn({ err }, 'semantic cache write failed');
      }
    },
  };
}
