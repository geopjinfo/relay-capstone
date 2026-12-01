import {
  context,
  propagation,
  ROOT_CONTEXT,
  SpanKind,
  SpanStatusCode,
  trace,
  type Attributes,
  type Link,
  type Span,
} from '@opentelemetry/api';
import { getNodeAutoInstrumentations } from '@opentelemetry/auto-instrumentations-node';
import { OTLPTraceExporter } from '@opentelemetry/exporter-trace-otlp-http';
import { NodeSDK, type NodeSDKConfiguration } from '@opentelemetry/sdk-node';
import type { OtlpExport } from '@relay/clients';
import type { QueryObserver } from '@relay/db';
import type { AiProvider, AttemptRecord, StepResult } from '@relay/engine';

const TRACER = 'relay-worker';

export type FlushOutcome = 'flushed' | 'failed' | 'timed_out';

export interface Tracing {
  /** Flushes and stops the SDK, within the flush timeout; never rejects. A no-op when off. */
  shutdown(): Promise<FlushOutcome>;
}

/** Well inside the worker's 30 s and the api's 8 s drain budgets. */
const FLUSH_TIMEOUT_MS = 2_000;
const REDACTED_URL_PART = '[Redacted]';

export interface TracingOptions {
  readonly enabled: boolean;
  /** OTEL_EXPORTER_OTLP_ENDPOINT, without the /v1/traces suffix. */
  readonly endpoint: string;
  readonly serviceName: string;
  /** OTLP headers and timeout (REQ-274); null or left out, the exporter reads its env as before. */
  readonly export?: Pick<OtlpExport, 'headers' | 'timeoutMs'>;
  /** How long shutdown waits for the last export; default 2 s. */
  readonly flushTimeoutMs?: number;
  /** Tests collect spans in memory instead of exporting over OTLP. */
  readonly spanProcessor?: NonNullable<NodeSDKConfiguration['spanProcessors']>[number];
}

/**
 * Starts the OTel SDK only when OTEL_ENABLED=true; off, nothing is registered and the API's
 * no-op tracer makes every span below free. Imports are static (CODING_STANDARDS boundary rule),
 * so the SDK modules load either way; only start() patches anything. The sampler comes from OTEL_TRACES_SAMPLER (SAD 12).
 */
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
    // undici carries traceparent to Prism-lite (REQ-126); the rest only add noise. Log lines get
    // span ids from our own mixin, so the pino instrumentation stays off (SAD 13.1.1 step 4).
    instrumentations: [
      getNodeAutoInstrumentations({
        '@opentelemetry/instrumentation-fs': { enabled: false },
        '@opentelemetry/instrumentation-dns': { enabled: false },
        '@opentelemetry/instrumentation-net': { enabled: false },
        // Inert under ESM today (D-122); off so a metrics scrape can never become a root span.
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

/** The span link back to the trigger, from the run's stored W3C traceparent. */
function triggerLink(traceParent: string | null): Link[] {
  if (traceParent === null) return [];
  const linked = trace.getSpanContext(
    propagation.extract(ROOT_CONTEXT, { traceparent: traceParent }),
  );
  return linked === undefined ? [] : [{ context: linked }];
}

/**
 * A root `worker.claim` span linked, not parented, to the trigger: a run can wait hours between
 * claims, and one ever-open trace per run would break backends (SAD 13.1.1).
 */
export async function inClaimSpan<T>(
  run: { readonly runId: string; readonly workflowId: string; readonly traceParent: string | null },
  fn: () => Promise<T>,
): Promise<T> {
  const span = trace.getTracer(TRACER).startSpan('worker.claim', {
    root: true,
    kind: SpanKind.CONSUMER,
    links: triggerLink(run.traceParent),
    attributes: { 'relay.run_id': run.runId, 'relay.workflow_id': run.workflowId },
  });
  return within(span, fn);
}

/** One span per attempt, so a retried step shows each try and the wait between them. */
export function inAttemptSpan<T>(
  step: { readonly nodeType: string; readonly stepSeq: number; readonly attempt: number },
  fn: () => Promise<T>,
): Promise<T> {
  const span = trace.getTracer(TRACER).startSpan('step.attempt', {
    attributes: {
      'relay.node_type': step.nodeType,
      'relay.step_seq': step.stepSeq,
      'relay.attempt': step.attempt,
    },
  });
  return within(span, fn);
}

/**
 * Puts the attempt's outcome on the active `step.attempt` span: class and replay, no payload.
 * A cancel read after the fence records the row as cancelled, so the span says so too.
 */
export function annotateAttempt(result: StepResult, cancelled = false): void {
  const span = trace.getActiveSpan();
  if (span === undefined) return;
  span.setAttribute('relay.step_status', cancelled ? 'cancelled' : result.kind);
  if (result.kind === 'failed') {
    span.setAttribute('relay.error_class', result.class);
    span.setAttribute('relay.error_code', result.error.code);
    span.setStatus({ code: SpanStatusCode.ERROR, message: result.error.code });
  }
  const records: readonly AttemptRecord[] =
    result.kind === 'succeeded' || result.kind === 'failed' ? (result.attempts ?? []) : [];
  span.setAttribute(
    'relay.replayed',
    records.some((r) => r.kind === 'http_call' && r.replayed),
  );
}

/** `ai.complete` around each model call; attributes are model names and token counts only. */
export function tracedAiProvider(provider: AiProvider): AiProvider {
  return {
    complete(request, signal) {
      const span = trace.getTracer(TRACER).startSpan('ai.complete', {
        kind: SpanKind.CLIENT,
        attributes: { 'gen_ai.request.model': request.model },
      });
      return within(span, async () => {
        const response = await provider.complete(request, signal);
        span.setAttributes({
          'gen_ai.response.model': response.model,
          'gen_ai.usage.input_tokens': response.usage.prompt,
          'gen_ai.usage.output_tokens': response.usage.completion,
        });
        return response;
      });
    },
  };
}

async function within<T>(span: Span, fn: () => Promise<T>): Promise<T> {
  try {
    return await context.with(trace.setSpan(context.active(), span), fn);
  } catch (err) {
    // The error's class only; a message can quote a payload (SAD 7 data governance).
    span.setStatus({ code: SpanStatusCode.ERROR });
    span.setAttribute('error.type', err instanceof Error ? err.name : typeof err);
    throw err;
  } finally {
    span.end();
  }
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
