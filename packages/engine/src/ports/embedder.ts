/** Every embedding Relay stores or searches with has this many dimensions (REQ-475, D-1662). */
export const EMBEDDING_DIMS = 1536;

/**
 * Turns text into vectors for knowledge bases (REQ-475). One model per embedder: a base records
 * it, and vectors from another model don't compare.
 */
export interface Embedder {
  readonly model: string;
  /**
   * One EMBEDDING_DIMS-long vector per text, in order. A provider failure throws UpstreamError;
   * the caller owns the timeout through `signal`.
   */
  embed(texts: readonly string[], signal: AbortSignal): Promise<number[][]>;
}
