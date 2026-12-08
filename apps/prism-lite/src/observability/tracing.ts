import {
  context,
  propagation,
  ROOT_CONTEXT,
  SpanKind,
  SpanStatusCode,
  trace,
  type Span,
} from '@opentelemetry/api';
import { OTLPTraceExporter } from '@opentelemetry/exporter-trace-otlp-http';
import { NodeSDK, type NodeSDKConfiguration } from '@opentelemetry/sdk-node';
import { AlwaysOnSampler } from '@opentelemetry/sdk-trace';
import {
  NO_TRACING,
  type GatewayTracer,
  type TraceAttributes,
  type UpstreamAttempt,
  type UpstreamOutcome,
} from '../domain/tracing.js';

const TRACER = 'prism-lite';
const FLUSH_TIMEOUT_MS = 2_000;

export interface TracingOptions {
  readonly enabled: boolean;
  readonly endpoint: string;
  readonly serviceName: string;
  readonly flushTimeoutMs?: number;
  /** Tests collect spans in memory instead of exporting over OTLP. */
  readonly spanProcessor?: NonNullable<NodeSDKConfiguration['spanProcessors']>[number];
}

export interface Tracing {
  readonly tracer: GatewayTracer;
  /** Flushes and stops the SDK within the flush timeout; never rejects. */
  shutdown(): Promise<'flushed' | 'failed' | 'timed_out'>;
}

/**
 * Starts the SDK only with OTEL_ENABLED (REQ-425). No auto-instrumentation: upstream calls get
 * our own client spans, and no traceparent goes out to a model provider.
 */
export function startTracing(options: TracingOptions): Tracing {
  if (!options.enabled) return { tracer: NO_TRACING, shutdown: () => Promise.resolve('flushed') };
  const sdk = new NodeSDK({
    serviceName: options.serviceName,
    metricReaders: [],
    logRecordProcessors: [],
    instrumentations: [],
    // Always sampled: a caller's traceparent picks the trace the spans join, but a -00 flag from
    // a public showcase key can't switch the gateway's own spans off.
    sampler: new AlwaysOnSampler(),
    ...(options.spanProcessor === undefined
      ? { traceExporter: new OTLPTraceExporter({ url: `${options.endpoint}/v1/traces` }) }
      : { spanProcessors: [options.spanProcessor] }),
  });
  sdk.start();
  return {
    tracer: otelTracer(),
    shutdown: () => boundedFlush(sdk.shutdown(), options.flushTimeoutMs ?? FLUSH_TIMEOUT_MS),
  };
}

async function boundedFlush(
  flush: Promise<void>,
  timeoutMs: number,
): Promise<'flushed' | 'failed' | 'timed_out'> {
  let timer: NodeJS.Timeout | undefined;
  const timedOut = new Promise<'timed_out'>((resolve) => {
    timer = setTimeout(() => {
      resolve('timed_out');
    }, timeoutMs);
    timer.unref();
  });
  try {
    return await Promise.race([
      flush.then(
        (): 'flushed' => 'flushed',
        (): 'failed' => 'failed',
      ),
      timedOut,
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/** The tracing port over the global OTel API; spans carry names, counts and codes only. */
export function otelTracer(): GatewayTracer {
  const tracer = () => trace.getTracer(TRACER);
  return {
    async request(carrier, attributes, fn) {
      const parent = propagation.extract(ROOT_CONTEXT, { ...carrier });
      const span = tracer().startSpan(
        'POST /v1/chat/completions',
        {
          kind: SpanKind.SERVER,
          attributes: {
            'http.request.method': 'POST',
            'http.route': '/v1/chat/completions',
            'gen_ai.operation.name': 'chat',
            ...attributes,
          },
        },
        parent,
      );
      const kept = { end: true };
      try {
        return await context.with(trace.setSpan(parent, span), () =>
          fn({
            annotate: (more: TraceAttributes) => {
              span.setAttributes(more);
              const status = more['http.response.status_code'];
              const serverFault =
                typeof status === 'number' && status >= 500 && more['prism.client_closed'] !== true;
              if (serverFault || more['error.type'] !== undefined)
                span.setStatus({ code: SpanStatusCode.ERROR });
            },
            discard: () => {
              kept.end = false;
            },
          }),
        );
      } catch (err) {
        // The app's error handler answers a throw here with a 500.
        span.setAttribute('http.response.status_code', 500);
        failed(span, err instanceof Error ? err.name : typeof err);
        throw err;
      } finally {
        // A span that is never ended is never handed to the exporter.
        if (kept.end) span.end();
      }
    },
    upstream(attempt: UpstreamAttempt) {
      const { target } = attempt;
      const span = tracer().startSpan(`chat ${target.model}`, {
        kind: SpanKind.CLIENT,
        attributes: {
          'gen_ai.operation.name': 'chat',
          'gen_ai.provider.name': target.vendor ?? target.provider,
          'gen_ai.request.model': target.model,
          'gen_ai.request.max_tokens': attempt.maxTokens,
          'prism.attempt': attempt.attempt,
          'prism.stream': attempt.stream,
          ...(attempt.connection ? { 'prism.connection_id': target.provider } : {}),
          ...(attempt.routeStep === undefined ? {} : { 'prism.route_step': attempt.routeStep }),
        },
      });
      return {
        end(outcome: UpstreamOutcome) {
          span.setAttribute('prism.outcome', outcome.outcome);
          // 0 is the client's own marker for no HTTP answer at all (a timeout, a refused target).
          if (outcome.status !== undefined && outcome.status > 0)
            span.setAttribute('http.response.status_code', outcome.status);
          if (outcome.usage !== undefined) {
            span.setAttributes({
              'gen_ai.usage.input_tokens': outcome.usage.prompt,
              'gen_ai.usage.output_tokens': outcome.usage.completion,
            });
          }
          if (outcome.outcome !== 'ok' && outcome.outcome !== 'open') failed(span, outcome.outcome);
          span.end();
        },
      };
    },
    skipped(target, reason) {
      trace.getActiveSpan()?.addEvent('route step skipped', {
        'gen_ai.request.model': target.model,
        'prism.target': target.provider,
        'prism.reason': reason,
      });
    },
    streamFailed(code) {
      const span = trace.getActiveSpan();
      if (span === undefined) return;
      span.setAttribute('prism.stream_failed', true);
      failed(span, code);
    },
  };
}

// The class only; a message can quote the provider's answer (SAD 7 data governance).
function failed(span: Span, type: string): void {
  span.setAttribute('error.type', type);
  span.setStatus({ code: SpanStatusCode.ERROR });
}
