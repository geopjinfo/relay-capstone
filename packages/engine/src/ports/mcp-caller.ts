/**
 * How the agent's MCP tool calls leave Relay (REQ-470): one call to one tool on the server a
 * pinned mcp connection names. The adapter lists the server's tools first and refuses a tool it
 * no longer lists, so a tool removed or renamed on the server fails closed. Throws UpstreamError.
 */
export interface McpCallRequest {
  readonly url: string;
  /** The connection's Authorization value; absent for a server that takes none. */
  readonly authorization?: string | undefined;
  readonly tool: string;
  readonly arguments: Readonly<Record<string, unknown>>;
  /** The step's `{run_id}:{step_seq}`, sent in `_meta` so a server that dedupes can. */
  readonly idempotencyKey: string | null;
}

export interface McpCallResult {
  /** The tool's own failure: the model sees it as the call's result, the step still succeeds. */
  readonly isError: boolean;
  readonly content: unknown;
  readonly structuredContent?: unknown;
}

export type McpCaller = (req: McpCallRequest, signal: AbortSignal) => Promise<McpCallResult>;
