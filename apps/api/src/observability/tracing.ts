import { randomBytes } from 'node:crypto';
import {
  context,
  propagation,
  ROOT_CONTEXT,
  SpanKind,
  SpanStatusCode,
  trace,
  type Attributes,
  type Context,
  type Span,
} from '@opentelemetry/api';
import { getNodeAutoInstrumentations } from '@opentelemetry/auto-instrumentations-node';
import { OTLPTraceExporter } from '@opentelemetry/exporter-trace-otlp-http';
import { NodeSDK, type NodeSDKConfiguration } from '@opentelemetry/sdk-node';
import type { OtlpExport } from '@relay/clients';
import type { QueryObserver } from '@relay/db';

const TRACER = 'relay-api';

export type FlushOutcome = 'flushed' | 'failed' | 'timed_out';

export interface Tracing {
  /** Flushes and stops the SDK, within the flush timeout; never rejects. A no-op when off. */
  shutdown(): Promise<FlushOutcome>;
}

/** Well inside the api's 8 s drain budget. */
const FLUSH_TIMEOUT_MS = 2_000;
const REDACTED_URL_PART = '[Redacted]';

export interface TracingOptions {
  readonly enabled: boolean;
  readonly endpoint: string;
  readonly serviceName: string;
  /** OTLP headers and timeout (REQ-274); null or left out, the exporter reads its env as before. */
  readonly export?: Pick<OtlpExport, 'headers' | 'timeoutMs'>;
  /** How long shutdown waits for the last export; default 2 s. */
  readonly flushTimeoutMs?: number;
  /** Tests collect spans in memory instead of exporting over OTLP. */
  readonly spanProcessor?: NonNullable<NodeSDKConfiguration['spanProcessors']>[number];
}

/** Same rule as the worker: the SDK starts only when OTEL_ENABLED=true (SAD 12). */
export function startTracing(options: TracingOptions): Tracing {
  if (!options.enabled) return { shutdown: () => Promise.resolve('flushed') };
  const sdk = new NodeSDK({
    serviceName: options.serviceName,
    // Traces only. Left unset, the SDK also builds OTLP metric and log exporters from the env,
    // aimed at localhost:4318 by default: Prometheus has the metrics, stdout has the logs, and an
    // exporter with nothing behind it stalls the shutdown flush.
    metricReaders: [],
    logRecordProcessors: [],
    ...(options.spanProcessor === undefined
      ? {
          traceExporter: new OTLPTraceExporter({
            url: `${options.endpoint}/v1/traces`,
            ...(options.export === undefined || options.export.headers === null
              ? {}
              : { headers: { ...options.export.headers } }),
            ...(options.export === undefined || options.export.timeoutMs === null
              ? {}
              : { timeoutMillis: options.export.timeoutMs }),
          }),
        }
      : { spanProcessors: [options.spanProcessor] }),
    // Request spans come from our own hooks (startRequestSpan), so http stays off and a
    // request never gets two server spans.
    instrumentations: [
      getNodeAutoInstrumentations({
        '@opentelemetry/instrumentation-fs': { enabled: false },
        '@opentelemetry/instrumentation-dns': { enabled: false },
        '@opentelemetry/instrumentation-net': { enabled: false },
        '@opentelemetry/instrumentation-http': { enabled: false },
        '@opentelemetry/instrumentation-pino': { enabled: false },
        '@opentelemetry/instrumentation-undici': {
          startSpanHook: outboundUrlAttributes,
          requestHook: classOnlyErrors,
        },
      }),
    ],
  });
  sdk.start();
  return {
    shutdown: () => boundedFlush(sdk.shutdown(), options.flushTimeoutMs ?? FLUSH_TIMEOUT_MS),
  };
}

/** A failed or hung export never fails or stalls the shutdown; the caller logs the outcome. */
async function boundedFlush(flush: Promise<void>, timeoutMs: number): Promise<FlushOutcome> {
  let timer: NodeJS.Timeout | undefined;
  const timedOut = new Promise<FlushOutcome>((resolve) => {
    timer = setTimeout(() => {
      resolve('timed_out');
    }, timeoutMs);
    timer.unref();
  });
  try {
    return await Promise.race([
      flush.then(
        (): FlushOutcome => 'flushed',
        (): FlushOutcome => 'failed',
      ),
      timedOut,
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Undici records a failed call's exception (message and stack) and puts the message in the
 * status; either can quote a host, a path or an abort reason. Keep the error code only, as our
 * own spans do (SAD 7 data governance).
 */
export function classOnlyErrors(span: Span): void {
  const setStatus = span.setStatus.bind(span);
  span.recordException = (exception) => {
    const name = typeof exception === 'object' && 'name' in exception ? exception.name : undefined;
    span.setAttribute('error.type', typeof name === 'string' ? name : 'Error');
  };
  span.setStatus = (status) => setStatus({ code: status.code });
}

/**
 * Outbound spans keep the origin only. A path or query can hold a templated payload value or
 * a key (an `http_request` url with `{{trigger.body.email}}`), and the undici instrumentation
 * only redacts credentials and a few signature params (SAD 7 data governance).
 */
export function outboundUrlAttributes(request: { readonly origin: string }): Attributes {
  return {
    'url.full': request.origin,
    'url.path': REDACTED_URL_PART,
    'url.query': REDACTED_URL_PART,
  };
}

/**
 * The server span of one request, named by route template. The returned context carries it, so
 * the handler's spans (run.trigger) nest under it. An incoming traceparent becomes a link.
 */
export function startRequestSpan(
  headers: Readonly<Record<string, string | string[] | undefined>>,
  method: string,
  route: string,
): { readonly span: Span; readonly context: Context } {
  // Linked, never parented: /hooks is public, and a caller's traceparent as parent would let it
  // choose the run's trace_id, or switch sampling off with a -00 flag (SAD 7, 13.1.1).
  const incoming = trace.getSpanContext(propagation.extract(ROOT_CONTEXT, headers));
  const span = trace.getTracer(TRACER).startSpan(`${method} ${route}`, {
    root: true,
    kind: SpanKind.SERVER,
    attributes: { 'http.request.method': method, 'http.route': route },
    links:
      incoming !== undefined && trace.isSpanContextValid(incoming) ? [{ context: incoming }] : [],
  });
  return { span, context: trace.setSpan(context.active(), span) };
}

/** The client closed the connection before a response was sent. */
export function abortRequestSpan(span: Span): void {
  span.setAttribute('relay.aborted', true);
  span.end();
}

export function endRequestSpan(span: Span, statusCode: number): void {
  span.setAttribute('http.response.status_code', statusCode);
  if (statusCode >= 500) span.setStatus({ code: SpanStatusCode.ERROR });
  span.end();
}

export interface RunTrace {
  /** Stored as `runs.trace_id`; every log line of the run carries it (REQ-027). */
  readonly traceId: string;
  /** Stored as `runs.trace_parent`; null with tracing off. */
  readonly traceParent: string | null;
  end(): void;
}

/**
 * The `run.trigger` span for a new run, under the active request span. With tracing off, the
 * trace id is still generated so logs correlate either way (SAD 12, 13.1.1 step 1).
 */
export function startRunTrace(workflowId: string): RunTrace {
  const span = trace.getTracer(TRACER).startSpan('run.trigger', {
    attributes: { 'relay.workflow_id': workflowId },
  });
  // Tracing off: the no-op span has no valid context, so the id is random and nothing links.
  // A sampled-out span still has a real context; keep it, so its claims link to the trigger.
  if (!trace.isSpanContextValid(span.spanContext())) {
    span.end();
    return { traceId: randomBytes(16).toString('hex'), traceParent: null, end: () => undefined };
  }
  const carrier: Record<string, string> = {};
  propagation.inject(trace.setSpan(context.active(), span), carrier);
  return {
    traceId: span.spanContext().traceId,
    traceParent: carrier['traceparent'] ?? null,
    end: () => {
      span.end();
    },
  };
}

/**
 * A database client span per statement (REQ-274, D-331), named `<operation> <table>`, with the
 * semconv `db.*` attributes and never the SQL text or a parameter. Only under an active span:
 * the worker's idle polls and the api's background jobs would otherwise make a root trace per
 * query. A failure records the SQLSTATE, not the message, which can quote a value.
 */
export const traceDbQuery: QueryObserver = async (query, run) => {
  // No active span, or one already ended (a timer that outlived its request) or sampled out.
  if (trace.getActiveSpan()?.isRecording() !== true) return run();
  const span = trace
    .getTracer(TRACER)
    .startSpan(query.table === null ? query.operation : `${query.operation} ${query.table}`, {
      kind: SpanKind.CLIENT,
      attributes: {
        'db.system.name': 'postgresql',
        'db.operation.name': query.operation,
        ...(query.table === null ? {} : { 'db.collection.name': query.table }),
      },
    });
  try {
    return await context.with(trace.setSpan(context.active(), span), run);
  } catch (err) {
    const code = typeof err === 'object' && err !== null && 'code' in err ? err.code : undefined;
    span.setStatus({ code: SpanStatusCode.ERROR });
    // Every SQLSTATE has a digit; Node's system codes (EPIPE, EBUSY) have none.
    const sqlState =
      typeof code === 'string' && /^(?=.*\d)[0-9A-Z]{5}$/.test(code) ? code : undefined;
    if (sqlState !== undefined) span.setAttribute('db.response.status_code', sqlState);
    span.setAttribute(
      'error.type',
      sqlState ?? (err instanceof Error ? err.constructor.name : typeof err),
    );
    throw err;
  } finally {
    span.end();
  }
};

/**
 * Runs `fn` under the root context, for a timer started inside a request whose work belongs to
 * no request (the event stream's shared tail, a stream's re-check): wraps a callback.
 */
export function detached<A extends unknown[]>(fn: (...args: A) => void): (...args: A) => void {
  return (...args) => {
    context.with(ROOT_CONTEXT, () => {
      fn(...args);
    });
  };
}
