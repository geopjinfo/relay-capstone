import { trace } from '@opentelemetry/api';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { startTracing } from '../../../src/observability/tracing.js';
import { spanCollector } from '../../support/span-collector.js';

afterEach(() => {
  vi.unstubAllEnvs();
});

// Its own file: each startTracing registers instrumentations (see tracing-flush.test.ts).
describe('sampler (REQ-274)', () => {
  it('REQ-274: the SDK builds its sampler from the OTEL_TRACES_SAMPLER the config validated', async () => {
    vi.stubEnv('OTEL_TRACES_SAMPLER', 'always_off');
    const collected = spanCollector();
    const tracing = startTracing({
      enabled: true,
      endpoint: 'http://localhost:4318',
      serviceName: 'relay-worker-sampler',
      spanProcessor: collected.processor,
    });
    const span = trace.getTracer('relay-worker').startSpan('sampled.out');
    expect(span.isRecording()).toBe(false);
    span.end();
    await tracing.shutdown();
    expect(collected.spans).toEqual([]);
  });
});
