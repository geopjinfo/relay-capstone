import type { Target } from './aliases.js';

/** Span attribute values; never prompt or answer text (SAD 7 data governance). */
export type TraceAttributes = Readonly<Record<string, string | number | boolean>>;

/**
 * The caller's W3C `traceparent`, so the gateway's spans join the caller's trace. `tracestate`
 * is left out: it is free text a caller chooses, and every exported span would carry it.
 */
export interface TraceCarrier {
  readonly traceparent?: string;
}

export interface RequestTrace {
  /** Adds attributes to the request span once the reply is known. */
  annotate(attributes: TraceAttributes): void;
  /**
   * Drops the request span unexported: a caller that never authenticated doesn't get to put spans
   * into a trace of its choosing, nor make the gateway export one per junk request.
   */
  discard(): void;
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
  readonly outcome:
    | 'ok'
    | 'open'
    | 'rate_limited'
    | 'unavailable'
    | 'timeout'
    | 'rejected'
    /** The call threw instead of answering: a bug here, not the provider's failure. */
    | 'internal';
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
  /** A stream that broke after its 200 went out, by error code, on the request span. */
  streamFailed(code: string): void;
}

const NO_SPAN: UpstreamSpan = { end: () => undefined };

export const NO_TRACING: GatewayTracer = {
  request: (...[, , fn]) => fn({ annotate: () => undefined, discard: () => undefined }),
  upstream: () => NO_SPAN,
  skipped: () => undefined,
  streamFailed: () => undefined,
};
