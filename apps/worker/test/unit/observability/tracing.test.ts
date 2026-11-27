import { createServer } from 'node:http';
import { SpanStatusCode } from '@opentelemetry/api';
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
beforeAll(() => {
  tracing = startTracing({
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

describe('span nesting and errors', () => {
  it('REQ-061: ai.complete is a child of the step.attempt it runs in', async () => {
    const provider = tracedAiProvider(new FakeAiProvider({ mode: 'canned', text: '{}' }));
    await inAttemptSpan({ nodeType: 'ai', stepSeq: 7, attempt: 1 }, () =>
      provider.complete(
        { model: 'mock-model', messages: [], temperature: 0, maxTokens: 8, deadlineMs: 1_000 },
        new AbortController().signal,
      ),
    );
    const attempt = collected.spans.find(
      (s) => s.name === 'step.attempt' && s.attributes['relay.step_seq'] === 7,
    );
    const ai = collected.spans.find(
      (s) =>
        s.name === 'ai.complete' && s.parentSpanContext?.spanId === attempt?.spanContext().spanId,
    );
    expect(ai).toBeDefined();
  });

  it('REQ-061: a throw ends the span with the error class only, never its message', async () => {
    class SecretLeakError extends Error {
      override name = 'SecretLeakError';
    }
    await expect(
      inAttemptSpan({ nodeType: 'notify', stepSeq: 8, attempt: 1 }, () =>
        Promise.reject(new SecretLeakError('maya@example.com')),
      ),
    ).rejects.toThrow(SecretLeakError);
    const span = collected.spans.find(
      (s) => s.name === 'step.attempt' && s.attributes['relay.step_seq'] === 8,
    );
    expect(span?.ended).toBe(true);
    expect(span?.status.code).toBe(SpanStatusCode.ERROR);
    expect(span?.attributes['error.type']).toBe('SecretLeakError');
    expect(JSON.stringify([span?.attributes, span?.status, span?.events])).not.toContain(
      'example.com',
    );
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
          {
            method: 'POST',
            // A templated url can carry a payload value and a key; neither may reach a span.
            url: `http://127.0.0.1:${String(port)}/users/maya@example.com/notify?api_key=k_throwaway`,
            headers: {},
            body: {},
          },
          new AbortController().signal,
        ),
      );
    } finally {
      server.close();
    }
    const attempt = collected.spans.find(
      (s) => s.name === 'step.attempt' && s.attributes['relay.step_seq'] === 1,
    );
    const outbound = collected.spans.find(
      (s) => s.parentSpanContext?.spanId === attempt?.spanContext().spanId,
    );
    expect(outbound).toBeDefined();
    expect(outbound?.attributes['url.full']).toBe(`http://127.0.0.1:${String(port)}`);
    const attrs = JSON.stringify(outbound?.attributes);
    expect(attrs).not.toContain('example.com');
    expect(attrs).not.toContain('k_throwaway');
    expect(attrs).not.toContain('/users');
    expect(received).toBe(
      `00-${outbound?.spanContext().traceId ?? ''}-${outbound?.spanContext().spanId ?? ''}-01`,
    );
  });

  it('REQ-080: a failed undici call keeps the error class, never its message or stack', async () => {
    // A port nobody listens on: bind, read the port, close.
    const probe = createServer();
    await new Promise<void>((resolve) => probe.listen(0, '127.0.0.1', resolve));
    const address = probe.address();
    const port = typeof address === 'object' && address !== null ? address.port : 0;
    await new Promise<void>((resolve) =>
      probe.close(() => {
        resolve();
      }),
    );
    const client = new HttpSideEffectClient({ timeoutMs: 2_000, maxResponseBytes: 1_024 });
    await inAttemptSpan({ nodeType: 'http_request', stepSeq: 9, attempt: 1 }, () =>
      client
        .send(
          {
            method: 'GET',
            url: `http://127.0.0.1:${String(port)}/users/maya@example.com`,
            headers: {},
            body: undefined,
          },
          new AbortController().signal,
        )
        .catch(() => undefined),
    );
    const attempt = collected.spans.find(
      (s) => s.name === 'step.attempt' && s.attributes['relay.step_seq'] === 9,
    );
    const outbound = collected.spans.find(
      (s) => s.parentSpanContext?.spanId === attempt?.spanContext().spanId,
    );
    expect(outbound?.status.code).toBe(SpanStatusCode.ERROR);
    expect(outbound?.status.message).toBeUndefined();
    expect(outbound?.events).toEqual([]);
    expect(typeof outbound?.attributes['error.type']).toBe('string');
    expect(JSON.stringify(outbound?.attributes)).not.toContain('example.com');
  });
});
