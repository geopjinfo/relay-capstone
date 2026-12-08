import type { NodeSDKConfiguration } from '@opentelemetry/sdk-node';

type SpanProcessor = NonNullable<NodeSDKConfiguration['spanProcessors']>[number];
export type FinishedSpan = Parameters<SpanProcessor['onEnd']>[0];

/** A span processor that keeps every ended span in memory, for tracing tests. */
export function spanCollector(): { processor: SpanProcessor; spans: FinishedSpan[] } {
  const spans: FinishedSpan[] = [];
  return {
    spans,
    processor: {
      onStart: () => undefined,
      onEnd: (span) => {
        spans.push(span);
      },
      forceFlush: () => Promise.resolve(),
      shutdown: () => Promise.resolve(),
    },
  };
}
