/** The HTTP methods an imported operation can have (REQ-493), in upper case as they go out. */
export const OPERATION_METHODS = [
  'GET',
  'PUT',
  'POST',
  'DELETE',
  'OPTIONS',
  'HEAD',
  'PATCH',
  'TRACE',
] as const;
export type OperationMethod = (typeof OPERATION_METHODS)[number];

/** Methods that only read: no step key, no dispatching row (D-004). */
export const READ_METHODS: ReadonlySet<string> = new Set(['GET', 'HEAD', 'OPTIONS']);

/** Which operation a `call_operation` step runs: pinned by version in the definition (REQ-494). */
export interface OperationRef {
  readonly workspaceId: string;
  readonly integration: string;
  readonly version: number;
  readonly operation: string;
}

/** One operation of one imported version, as the importer stored it. */
export interface PinnedOperation {
  readonly method: OperationMethod;
  /** The spec's path template, such as `/charges/{id}`. */
  readonly path: string;
  /** The version's server URLs in spec order, as the spec wrote them. */
  readonly servers: readonly string[];
  /** The importer's linear checks (D-1292): for `{path, query, header, body}`, and for a 2xx body. */
  readonly paramsCheck: Readonly<Record<string, unknown>>;
  readonly outputCheck: unknown;
}

/** The worker's read of imported operations; versions are append-only, so a pin always reads the same. */
export interface OperationSource {
  /** Null when the workspace has no such integration, version or operation. */
  get(ref: OperationRef, signal: AbortSignal): Promise<PinnedOperation | null>;
}
