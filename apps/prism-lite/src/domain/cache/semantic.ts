// The semantic cache's shapes (REQ-524), shared by its service and its repository.

/** Where a semantic cache entry may be served: one key, one scope, one embedding model (REQ-524). */
export interface SemanticScope {
  readonly keyId: string;
  /** SHA-256 hex over the key id, alias, max_tokens, the params and the earlier messages. */
  readonly scopeHash: string;
  readonly embedModel: string;
}

/** A stored answer with the vector of the prompt it answered; never the prompt itself. */
export interface SemanticEntry {
  readonly promptHash: string;
  readonly embedding: Float32Array;
  readonly provider: string;
  readonly model: string;
  readonly body: Readonly<Record<string, unknown>>;
  readonly promptTokens: number | null;
  readonly completionTokens: number | null;
}

export interface SemanticStore {
  /** The live entry for this exact (normalised) prompt in this scope, if any. */
  exact(scope: SemanticScope, promptHash: string): Promise<SemanticEntry | undefined>;
  /** The scope's `limit` newest live vectors, newest first, without their answers. */
  vectors(
    scope: SemanticScope,
    limit: number,
  ): Promise<readonly { readonly id: string; readonly embedding: Float32Array }[]>;
  /** One live entry by id, only if it is still in this scope; it may have expired since. */
  entry(scope: SemanticScope, id: string): Promise<SemanticEntry | undefined>;
  /** Stores or replaces the scope's entry for this prompt; it expires ttlMs from the database's now(). */
  put(scope: SemanticScope, entry: SemanticEntry, ttlMs: number): Promise<void>;
}
