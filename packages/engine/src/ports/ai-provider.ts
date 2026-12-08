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
   * The step's `{run_id}:{step_seq}` (D-004), the same for the repair call. A provider sends it
   * only when its config asks, so the gateway can link its log row to the step (REQ-419).
   */
  readonly stepKey?: string;
  /**
   * `first` for the step's first call, `repair` for its one repair. Sent beside `stepKey`, so a
   * gateway that replays a finished answer never gives the repair the first answer (REQ-570).
   */
  readonly callPhase?: 'first' | 'repair';
  /** The run's `trace_id`, sent beside `stepKey` under the same config (REQ-419). */
  readonly traceId?: string;
  /**
   * A workspace route to call instead of `model` (REQ-416): the gateway gets the route name as
   * the model and the workspace's run key as the bearer, and `version` when the run pinned one.
   */
  readonly route?: AiRoute;
  /**
   * The workflow opted in to the gateway's exact-match cache (REQ-422). Set on a step's first call
   * only, never the repair, and sent only by a provider configured for a gateway.
   */
  readonly cacheAllowed?: boolean;
  /**
   * Keeps cached answers apart per workspace (REQ-422): the worker's one gateway key serves
   * every workspace, so without it one workspace could get, or probe for, another's answer.
   */
  readonly cacheScope?: string;
}

/** Which route a call goes to, and the key it is sent with; the key is never stored or traced. */
export interface AiRoute {
  readonly name: string;
  readonly version?: number;
  readonly apiKey: string;
}

/** The header the gateway answers a route call's version in, and takes a pin from (REQ-415). */
export const ROUTE_VERSION_HEADER = 'x-prism-route-version';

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
