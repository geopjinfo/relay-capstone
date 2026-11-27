import { describe, expect, it } from 'vitest';
import { startRunTrace, startTracing } from '../../../src/observability/tracing.js';

describe('api tracing off', () => {
  it('REQ-027: with OTEL_ENABLED=false a run still gets a trace_id for its logs, and no traceparent', async () => {
    const tracing = await startTracing({
      enabled: false,
      endpoint: 'http://localhost:4318',
      serviceName: 'relay-api-test',
    });
    const a = startRunTrace('wf_demo');
    const b = startRunTrace('wf_demo');
    expect(a.traceId).toMatch(/^[0-9a-f]{32}$/);
    expect(a.traceId).not.toBe(b.traceId);
    expect(a.traceParent).toBeNull();
    await tracing.shutdown();
  });
});
