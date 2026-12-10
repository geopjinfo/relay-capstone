/** Every embedding Relay stores or searches with has this many dimensions (REQ-475, D-1662). */
export const EMBEDDING_DIMS = 1536;

/**
 * Turns text into vectors for knowledge bases (REQ-475). One model per embedder: a base records
 * it, and vectors from another model don't compare.
 */
/**
 * Whether pgvector can store `v` and cosine can rank it: EMBEDDING_DIMS long, every value finite,
 * not all zeros (a zero vector has no direction, so its cosine distance is NaN).
 */
export function isUsableEmbedding(v: readonly number[]): boolean {
  return v.length === EMBEDDING_DIMS && v.every(Number.isFinite) && v.some((x) => x !== 0);
}

export interface Embedder {
  readonly model: string;
  /**
   * One EMBEDDING_DIMS-long vector per text, in order. A provider failure throws UpstreamError;
   * the caller owns the timeout through `signal`. A provider that charges calls `onUsage` with each
   * answered request's input tokens, so a metered caller books what was spent even when a later
   * request fails (REQ-754).
   */
  embed(
    texts: readonly string[],
    signal: AbortSignal,
    onUsage?: (promptTokens: number) => void,
  ): Promise<number[][]>;
}
