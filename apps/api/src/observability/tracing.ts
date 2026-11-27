import { randomBytes } from 'node:crypto';
import {
  context,
  propagation,
  SpanKind,
  SpanStatusCode,
  trace,
  type Context,
  type Span,
} from '@opentelemetry/api';
import type { NodeSDKConfiguration } from '@opentelemetry/sdk-node';

const TRACER = 'relay-api';

export interface Tracing {
  shutdown(): Promise<void>;
}

export interface TracingOptions {
  readonly enabled: boolean;
  readonly endpoint: string;
  readonly serviceName: string;
  /** Tests collect spans in memory instead of exporting over OTLP. */
  readonly spanProcessor?: NonNullable<NodeSDKConfiguration['spanProcessors']>[number];
}

/** Same rule as the worker: the SDK loads only when OTEL_ENABLED=true (SAD 12). */
export async function startTracing(options: TracingOptions): Promise<Tracing> {
  if (!options.enabled) return { shutdown: () => Promise.resolve() };
  const [{ NodeSDK }, { OTLPTraceExporter }, { getNodeAutoInstrumentations }] = await Promise.all([
    import('@opentelemetry/sdk-node'),
    import('@opentelemetry/exporter-trace-otlp-http'),
    import('@opentelemetry/auto-instrumentations-node'),
  ]);
  const sdk = new NodeSDK({
    serviceName: options.serviceName,
    ...(options.spanProcessor === undefined
      ? { traceExporter: new OTLPTraceExporter({ url: `${options.endpoint}/v1/traces` }) }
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
      }),
    ],
  });
  sdk.start();
  return { shutdown: () => sdk.shutdown() };
}

/**
 * The server span of one request, named by route template. The returned context carries it, so
 * the handler's spans (run.trigger) nest under it. An incoming traceparent is honoured.
 */
export function startRequestSpan(
  headers: Readonly<Record<string, string | string[] | undefined>>,
  method: string,
  route: string,
): { readonly span: Span; readonly context: Context } {
  const parent = propagation.extract(context.active(), headers);
  const span = trace.getTracer(TRACER).startSpan(
    `${method} ${route}`,
    {
      kind: SpanKind.SERVER,
      attributes: { 'http.request.method': method, 'http.route': route },
    },
    parent,
  );
  return { span, context: trace.setSpan(parent, span) };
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
  if (!span.isRecording()) {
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
