import { createServer } from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { HttpSideEffectClient } from '@relay/clients';
import { FakeAiProvider } from '@relay/engine/testing';
import {
  inAttemptSpan,
  startTracing,
  tracedAiProvider,
  type Tracing,
} from '../../../src/observability/tracing.js';
import { spanCollector } from '../../support/span-collector.js';

const collected = spanCollector();
let tracing: Tracing;
beforeAll(async () => {
  tracing = await startTracing({
    enabled: true,
    endpoint: 'http://localhost:4318',
    serviceName: 'relay-worker-test',
    spanProcessor: collected.processor,
  });
});
afterAll(async () => {
  await tracing.shutdown();
});

describe('ai.complete span', () => {
  it('REQ-061: records model names and token counts, never the prompt or reply', async () => {
    const provider = tracedAiProvider(
      new FakeAiProvider({ mode: 'canned', text: '{"category":"refund"}' }),
    );
    await provider.complete(
      {
        model: 'mock-model',
        messages: [{ role: 'user', content: 'customer@example.com says refund' }],
        temperature: 0,
        maxTokens: 64,
        deadlineMs: 1_000,
      },
      new AbortController().signal,
    );
    const span = collected.spans.find((s) => s.name === 'ai.complete');
    expect(span?.attributes['gen_ai.request.model']).toBe('mock-model');
    expect(typeof span?.attributes['gen_ai.usage.input_tokens']).toBe('number');
    const attrs = JSON.stringify(span?.attributes);
    expect(attrs).not.toContain('example.com');
    expect(attrs).not.toContain('refund');
  });
});

describe('outbound calls', () => {
  it('REQ-061: an undici call inside an attempt is a child span and carries its traceparent', async () => {
    let received: string | undefined;
    const server = createServer((req, res) => {
      const header = req.headers['traceparent'];
      received = typeof header === 'string' ? header : undefined;
      res.writeHead(200, { 'content-type': 'application/json' }).end('{"delivered":true}');
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    const port = typeof address === 'object' && address !== null ? address.port : 0;
    const client = new HttpSideEffectClient({ timeoutMs: 2_000, maxResponseBytes: 1_024 });
    try {
      await inAttemptSpan({ nodeType: 'notify', stepSeq: 1, attempt: 1 }, () =>
        client.send(
          { method: 'POST', url: `http://127.0.0.1:${String(port)}/notify`, headers: {}, body: {} },
          new AbortController().signal,
        ),
      );
    } finally {
      server.close();
    }
    const attempt = collected.spans.find((s) => s.name === 'step.attempt');
    const outbound = collected.spans.find(
      (s) => s.parentSpanContext?.spanId === attempt?.spanContext().spanId,
    );
    expect(outbound).toBeDefined();
    expect(received).toBe(
      `00-${outbound?.spanContext().traceId ?? ''}-${outbound?.spanContext().spanId ?? ''}-01`,
    );
  });
});
