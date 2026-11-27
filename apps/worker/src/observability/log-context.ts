import { AsyncLocalStorage } from 'node:async_hooks';
import { trace } from '@opentelemetry/api';
import type { Logger } from 'pino';

/** Ids for log lines only, never for correctness state (SAD 13.1.1). */
export interface LogFields {
  readonly run_id?: string;
  readonly workflow_id?: string;
  readonly trace_id?: string;
  readonly step_seq?: number;
}

const store = new AsyncLocalStorage<LogFields>();

/** Runs `fn` with `fields` added to the ambient log context. */
export function withLogFields<T>(fields: LogFields, fn: () => T): T {
  return store.run({ ...store.getStore(), ...fields }, fn);
}

/**
 * The pino mixin: ambient ids for lines from code that wasn't handed a bound logger. A field the
 * logger already binds, or the call passes, is skipped, so a line never carries it twice.
 */
export function logContextMixin(
  merge: object,
  _level: number,
  logger: Logger,
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  // With tracing on, the active span's ids, under names that never clash with the run's
  // trace_id (SAD 13.1.1 step 4). Off, there's no recording span and nothing is added.
  const span = trace.getActiveSpan();
  if (span?.isRecording() === true) {
    const { traceId, spanId } = span.spanContext();
    out['otel_trace_id'] = traceId;
    out['span_id'] = spanId;
  }
  const fields = store.getStore();
  if (fields === undefined) return out;
  const bound = logger.bindings();
  for (const [key, value] of Object.entries(fields)) {
    if (value !== undefined && !Object.hasOwn(bound, key) && !Object.hasOwn(merge, key)) {
      out[key] = value;
    }
  }
  return out;
}
