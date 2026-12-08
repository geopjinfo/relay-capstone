/** Which knowledge base a `retrieve` step searches: one of its run's workspace (REQ-475). */
export interface KnowledgeRef {
  readonly workspaceId: string;
  readonly knowledgeBase: string;
}

/** A stored chunk near the query; distance is cosine distance, 0 for the same direction. */
export interface KnowledgePassage {
  readonly documentId: string;
  /** The chunk's place in its document, from 0. */
  readonly chunk: number;
  readonly text: string;
  readonly title: string;
  readonly source: string | null;
  readonly distance: number;
}

/**
 * The worker's read of knowledge bases (REQ-475, D-1665). A database failure throws
 * DatabaseFailureError, so the worker hands the lease back rather than failing the step.
 */
export interface KnowledgeSource {
  /** The base's embedding model, or null when the workspace has no base by that name. */
  model(ref: KnowledgeRef): Promise<string | null>;
  /** The `k` (1 to 100) chunks nearest to `vector`, nearest first. */
  nearest(ref: KnowledgeRef, vector: readonly number[], k: number): Promise<KnowledgePassage[]>;
}
