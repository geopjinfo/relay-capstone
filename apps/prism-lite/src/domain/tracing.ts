import type { Target } from './aliases.js';

/** Span attribute values; never prompt or answer text (SAD 7 data governance). */
export type TraceAttributes = Readonly<Record<string, string | number | boolean>>;

/** The W3C headers a caller sent, so the gateway's spans join the caller's trace. */
export interface TraceCarrier {
  readonly traceparent?: string;
  readonly tracestate?: string;
}

export interface RequestTrace {
  /** Adds attributes to the request span once the reply is known. */
  annotate(attributes: TraceAttributes): void;
}

export interface UpstreamAttempt {
  readonly target: Target;
  /** A workspace route's leg calls a stored connection; `target.provider` is then its id. */
  readonly connection: boolean;
  readonly attempt: number;
  readonly stream: boolean;
  readonly maxTokens: number;
  readonly routeStep?: number;
}

export interface UpstreamOutcome {
  /** `ok`, a stream that opened, or the failure class. */
  readonly outcome: 'ok' | 'open' | 'rate_limited' | 'unavailable' | 'timeout' | 'rejected';
  readonly status?: number;
  readonly usage?: { readonly prompt: number; readonly completion: number };
}

export interface UpstreamSpan {
  end(outcome: UpstreamOutcome): void;
}

/**
 * The gateway's tracing port (REQ-425). Off, every call is a no-op, so the service and routes
 * never ask whether tracing is on.
 */
export interface GatewayTracer {
  /** Runs one chat request inside a server span whose parent is the caller's traceparent. */
  request<T>(
    carrier: TraceCarrier,
    attributes: TraceAttributes,
    fn: (trace: RequestTrace) => Promise<T>,
  ): Promise<T>;
  /** A client span for one upstream attempt, a child of the request span. */
  upstream(attempt: UpstreamAttempt): UpstreamSpan;
  /** A route step the breaker skipped, as an event on the request span. */
  skipped(target: Target, reason: string): void;
}

const NO_SPAN: UpstreamSpan = { end: () => undefined };

export const NO_TRACING: GatewayTracer = {
  request: (...[, , fn]) => fn({ annotate: () => undefined }),
  upstream: () => NO_SPAN,
  skipped: () => undefined,
};
