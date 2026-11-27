import {
  context,
  propagation,
  ROOT_CONTEXT,
  SpanKind,
  SpanStatusCode,
  trace,
  type Link,
  type Span,
} from '@opentelemetry/api';
import { getNodeAutoInstrumentations } from '@opentelemetry/auto-instrumentations-node';
import { OTLPTraceExporter } from '@opentelemetry/exporter-trace-otlp-http';
import { NodeSDK, type NodeSDKConfiguration } from '@opentelemetry/sdk-node';
import type { AiProvider, AttemptRecord, StepResult } from '@relay/engine';

const TRACER = 'relay-worker';

export interface Tracing {
  /** Flushes and stops the SDK; a no-op when tracing is off. */
  shutdown(): Promise<void>;
}

export interface TracingOptions {
  readonly enabled: boolean;
  /** OTEL_EXPORTER_OTLP_ENDPOINT, without the /v1/traces suffix. */
  readonly endpoint: string;
  readonly serviceName: string;
  /** Tests collect spans in memory instead of exporting over OTLP. */
  readonly spanProcessor?: NonNullable<NodeSDKConfiguration['spanProcessors']>[number];
}

/**
 * Starts the OTel SDK only when OTEL_ENABLED=true; off, nothing is registered and the API's
 * no-op tracer makes every span below free. Imports are static (CODING_STANDARDS boundary rule),
 * so the SDK modules load either way; only start() patches anything. The sampler comes from OTEL_TRACES_SAMPLER (SAD 12).
 */
export function startTracing(options: TracingOptions): Tracing {
  if (!options.enabled) return { shutdown: () => Promise.resolve() };
  const sdk = new NodeSDK({
    serviceName: options.serviceName,
    ...(options.spanProcessor === undefined
      ? { traceExporter: new OTLPTraceExporter({ url: `${options.endpoint}/v1/traces` }) }
      : { spanProcessors: [options.spanProcessor] }),
    // undici carries traceparent to Prism-lite (REQ-126); the rest only add noise. Log lines get
    // span ids from our own mixin, so the pino instrumentation stays off (SAD 13.1.1 step 4).
    instrumentations: [
      getNodeAutoInstrumentations({
        '@opentelemetry/instrumentation-fs': { enabled: false },
        '@opentelemetry/instrumentation-dns': { enabled: false },
        '@opentelemetry/instrumentation-net': { enabled: false },
        '@opentelemetry/instrumentation-pino': { enabled: false },
      }),
    ],
  });
  sdk.start();
  return { shutdown: () => sdk.shutdown() };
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

/** Puts the attempt's outcome on the active `step.attempt` span: class and replay, no payload. */
export function annotateAttempt(result: StepResult): void {
  const span = trace.getActiveSpan();
  if (span === undefined) return;
  span.setAttribute('relay.step_status', result.kind);
  if (result.kind === 'failed') {
    span.setAttribute('error.class', result.class);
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
