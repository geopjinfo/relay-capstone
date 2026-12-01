export interface ChatMessage {
  readonly role: 'system' | 'user' | 'assistant';
  readonly content: string;
}

export interface AiRequest {
  readonly model: string;
  readonly messages: readonly ChatMessage[];
  readonly temperature: number;
  /** AI_MAX_TOKENS, sent on every call (REQ-075). */
  readonly maxTokens: number;
  /** Time left on this attempt's own timeout; the provider sends it as the deadline header (REQ-064). */
  readonly deadlineMs: number;
  /**
   * The `ai` node's output_schema (REQ-428). A provider may send it as structured output when its
   * config allows; one that doesn't must leave the request body exactly as without it.
   */
  readonly outputSchema?: Readonly<Record<string, unknown>>;
  /**
   * Set only on a first call of a workflow an operator opted into the gateway cache; a repair
   * is never cacheable, since it exists to replace the answer a cache would hand back (REQ-280).
   */
  readonly cacheable?: true;
}

export interface AiResponse {
  readonly text: string;
  readonly usage: { readonly prompt: number; readonly completion: number };
  /** The model the provider says answered, which can differ from the one requested (REQ-078). */
  readonly model: string;
  /** 'stop', 'length', ...: copied to the attempt in the trace. */
  readonly finishReason: string;
  /** Provider or gateway headers worth keeping, such as x-prism-*; copied to the trace. */
  readonly meta?: Readonly<Record<string, string>>;
}

/**
 * The engine's only way to reach a model (D-010). FakeAiProvider (./testing) and
 * OpenAiCompatibleProvider (packages/clients) implement it. Throws UpstreamError with a class,
 * under the same rule as SideEffectClient.
 */
export interface AiProvider {
  complete(request: AiRequest, signal: AbortSignal): Promise<AiResponse>;
}
