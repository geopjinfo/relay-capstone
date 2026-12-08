import type { ErrorClass } from '../types.js';

export interface OutboundRequest {
  /** http_request sends the first four; an imported operation can use any of them (REQ-494). */
  readonly method: 'GET' | 'POST' | 'PUT' | 'DELETE' | 'PATCH' | 'HEAD' | 'OPTIONS';
  readonly url: string;
  readonly headers: Readonly<Record<string, string>>;
  /** Sent as JSON; never sent on GET or HEAD. */
  readonly body?: unknown;
  /**
   * The JSON body exactly as signed (REQ-465): sent byte for byte in place of `body`, so the
   * receiver checks the signature over what it got. Omitted on GET.
   */
  readonly rawBody?: string;
  /** This call's own timeout, which can only shorten the client's (REQ-465). */
  readonly timeoutMs?: number;
  /** This call's own response cap, which can only lower the client's (REQ-465). */
  readonly maxResponseBytes?: number;
  /**
   * The statuses that count as an answer (REQ-572), in place of 2xx. Any other status still
   * throws upstream_http with its class, as without the list.
   */
  readonly successStatuses?: readonly number[];
  /** Answer a 2xx's body as its raw bytes (a Uint8Array), whatever its content type (REQ-463). */
  readonly binary?: boolean;
  /**
   * Sent as the Idempotency-Key header; set only for side effects (D-004). `headers` never
   * carries one: the executor drops any the definition sets, so this value is the only key.
   */
  readonly idempotencyKey?: string;
}

export interface OutboundResponse {
  readonly status: number;
  /** Parsed JSON when the response is application/json, the text otherwise; bytes when asked. */
  readonly body: unknown;
  /** The receiver answered from its idempotency cache (x-mockworld-replayed: true). */
  readonly replayed: boolean;
}

/**
 * The engine's port for every outbound HTTP call (packages/clients implements it with undici).
 * Resolves only for a 2xx, or a status the request's successStatuses lists. Everything else
 * throws UpstreamError with its class.
 */
export interface SideEffectClient {
  send(request: OutboundRequest, signal: AbortSignal): Promise<OutboundResponse>;
}

export type UpstreamErrorCode =
  | 'upstream_timeout'
  | 'upstream_network'
  | 'upstream_http'
  | 'response_too_large'
  // A 2xx the client can't use: JSON that doesn't parse, or a model reply missing its fields.
  | 'upstream_invalid_response'
  // A request the HTTP library refuses before sending: a bad header name or value, say.
  | 'invalid_request'
  // The SSRF guard refused the destination's address before connecting (REQ-268).
  | 'destination_blocked';

export interface UpstreamErrorDetails extends ErrorOptions {
  /** The HTTP status, for upstream_http. */
  readonly status?: number;
  /** The response body as parsed (JSON or text), for upstream_http. */
  readonly body?: unknown;
  /** A 2xx the client couldn't use was a receiver replay (x-mockworld-replayed: true). */
  readonly replayed?: boolean;
  /**
   * The connection was never made: the name didn't resolve or the port refused it, so no byte of
   * the request left (REQ-585, D-1604). Still transient; recovery reads it as proof of no effect.
   */
  readonly notSent?: boolean;
}

export class UpstreamError extends Error {
  override readonly name = 'UpstreamError';
  readonly class: ErrorClass;
  readonly status: number | undefined;
  readonly body: unknown;
  readonly replayed: boolean;
  readonly notSent: boolean;

  constructor(
    readonly code: UpstreamErrorCode,
    errorClass: ErrorClass,
    message: string,
    details: UpstreamErrorDetails = {},
  ) {
    super(message, details.cause === undefined ? undefined : { cause: details.cause });
    this.class = errorClass;
    this.status = details.status;
    this.body = details.body;
    this.replayed = details.replayed ?? false;
    this.notSent = details.notSent ?? false;
  }
}
