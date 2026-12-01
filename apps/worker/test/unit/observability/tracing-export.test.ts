import { createServer, type IncomingHttpHeaders } from 'node:http';
import { trace } from '@opentelemetry/api';
import { describe, expect, it } from 'vitest';
import { startTracing } from '../../../src/observability/tracing.js';

// Its own file: each startTracing registers instrumentations (see tracing-flush.test.ts).
describe('OTLP export (REQ-274)', () => {
  it('REQ-274: spans reach the collector at /v1/traces with the configured auth headers', async () => {
    const received: { url: string | undefined; headers: IncomingHttpHeaders }[] = [];
    const collector = createServer((req, res) => {
      received.push({ url: req.url, headers: req.headers });
      req.resume();
      req.on('end', () => res.writeHead(200).end());
    });
    await new Promise<void>((resolve) => collector.listen(0, '127.0.0.1', resolve));
    const address = collector.address();
    const port = typeof address === 'object' && address !== null ? address.port : 0;
    try {
      const tracing = startTracing({
        enabled: true,
        endpoint: `http://127.0.0.1:${String(port)}`,
        serviceName: 'relay-worker-export',
        export: { headers: { 'x-honeycomb-team': 'k_throwaway' }, timeoutMs: 2_000 },
      });
      trace.getTracer('relay-worker').startSpan('export.probe').end();
      await expect(tracing.shutdown()).resolves.toBe('flushed');
    } finally {
      collector.close();
    }
    expect(received).toHaveLength(1);
    expect(received[0]?.url).toBe('/v1/traces');
    expect(received[0]?.headers['x-honeycomb-team']).toBe('k_throwaway');
  });
});
