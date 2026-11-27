import { describe, expect, it } from 'vitest';
import { startTracing } from '../../../src/observability/tracing.js';

// Its own file: each startTracing registers instrumentations, and two in one process would
// patch undici twice.
describe('flush', () => {
  it('REQ-073: a collector that never answers costs at most the flush timeout', async () => {
    const hung = startTracing({
      enabled: true,
      endpoint: 'http://localhost:4318',
      serviceName: 'relay-worker-hung',
      flushTimeoutMs: 50,
      spanProcessor: {
        onStart: () => undefined,
        onEnd: () => undefined,
        forceFlush: () => new Promise<void>(() => undefined),
        shutdown: () => new Promise<void>(() => undefined),
      },
    });
    await expect(hung.shutdown()).resolves.toBe('timed_out');
  });

  it('REQ-073: tracing off flushes nothing and says so', async () => {
    await expect(
      startTracing({ enabled: false, endpoint: 'http://x', serviceName: 's' }).shutdown(),
    ).resolves.toBe('flushed');
  });
});
