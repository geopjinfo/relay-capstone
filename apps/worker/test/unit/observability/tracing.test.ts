import { createServer } from 'node:http';
import { SpanKind, SpanStatusCode } from '@opentelemetry/api';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  createSsrfGuardedAgent,
  HttpSideEffectClient,
  OpenAiCompatibleProvider,
} from '@relay/clients';
import { FakeAiProvider } from '@relay/engine/testing';
import {
  inAttemptSpan,
  inClaimSpan,
  startTracing,
  traceDbQuery,
  tracedAiProvider,
  type AiSpanOptions,
  type Tracing,
} from '../../../src/observability/tracing.js';
import { spanCollector } from '../../support/span-collector.js';

const collected = spanCollector();
const MOCK: AiSpanOptions = {
  provider: 'mock',
  baseUrl: 'http://mock-llm:9001/v1',
  captureContent: false,
};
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
      MOCK,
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
    const provider = tracedAiProvider(new FakeAiProvider({ mode: 'canned', text: '{}' }), MOCK);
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

/** A local server that records each request's traceparent and answers with `body`. */
async function recordingServer(body: string) {
  const seen: (string | undefined)[] = [];
  const server = createServer((req, res) => {
    const header = req.headers['traceparent'];
    seen.push(typeof header === 'string' ? header : undefined);
    res.writeHead(200, { 'content-type': 'application/json' }).end(body);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  const port = typeof address === 'object' && address !== null ? address.port : 0;
  return { seen, port, close: () => server.close() };
}

const traceparentOf = (span: { spanContext(): { traceId: string; spanId: string } } | undefined) =>
  `00-${span?.spanContext().traceId ?? ''}-${span?.spanContext().spanId ?? ''}-01`;

describe('traceparent on every outbound call (REQ-274)', () => {
  it('REQ-274: the model call carries the traceparent of its client span, under ai.complete', async () => {
    const srv = await recordingServer(
      JSON.stringify({
        model: 'gpt-test',
        choices: [{ message: { content: '{}' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 3, completion_tokens: 1 },
      }),
    );
    try {
      const provider = tracedAiProvider(
        new OpenAiCompatibleProvider({
          baseUrl: `http://127.0.0.1:${String(srv.port)}/v1`,
          apiKey: 'sk-throwaway',
          maxResponseBytes: 10_000,
        }),
        {
          provider: 'direct',
          baseUrl: `http://127.0.0.1:${String(srv.port)}/v1`,
          captureContent: false,
        },
      );
      await inAttemptSpan({ nodeType: 'ai', stepSeq: 21, attempt: 1 }, () =>
        provider.complete(
          { model: 'gpt-test', messages: [], temperature: 0, maxTokens: 8, deadlineMs: 2_000 },
          new AbortController().signal,
        ),
      );
    } finally {
      srv.close();
    }
    const ai = collected.spans.find(
      (s) => s.name === 'ai.complete' && s.attributes['gen_ai.response.model'] === 'gpt-test',
    );
    const outbound = collected.spans.find(
      (s) => s.parentSpanContext?.spanId === ai?.spanContext().spanId,
    );
    expect(outbound).toBeDefined();
    expect(srv.seen).toEqual([traceparentOf(outbound)]);
  });

  it('REQ-274: an http_request call through the SSRF-guarded dispatcher carries it too', async () => {
    const srv = await recordingServer('{"ok":true}');
    const client = new HttpSideEffectClient({
      timeoutMs: 2_000,
      maxResponseBytes: 1_024,
      dispatcher: createSsrfGuardedAgent({ allow: [`127.0.0.1:${String(srv.port)}`] }),
    });
    try {
      await inAttemptSpan({ nodeType: 'http_request', stepSeq: 22, attempt: 1 }, () =>
        client.send(
          {
            method: 'POST',
            url: `http://127.0.0.1:${String(srv.port)}/hook`,
            headers: {},
            body: {},
          },
          new AbortController().signal,
        ),
      );
    } finally {
      srv.close();
    }
    const attempt = collected.spans.find(
      (s) => s.name === 'step.attempt' && s.attributes['relay.step_seq'] === 22,
    );
    const outbound = collected.spans.find(
      (s) => s.parentSpanContext?.spanId === attempt?.spanContext().spanId,
    );
    expect(srv.seen).toEqual([traceparentOf(outbound)]);
  });
});

describe('database spans (REQ-274)', () => {
  it('REQ-274: a statement inside a claim is a client span named by operation and table', async () => {
    await inClaimSpan({ runId: 'run_db1', workflowId: 'wf_db', traceParent: null }, () =>
      traceDbQuery({ operation: 'UPDATE', table: 'jobs' }, () => Promise.resolve(1)),
    );
    const claim = collected.spans.find(
      (s) => s.name === 'worker.claim' && s.attributes['relay.run_id'] === 'run_db1',
    );
    const db = collected.spans.find((s) => s.name === 'UPDATE jobs');
    expect(db?.parentSpanContext?.spanId).toBe(claim?.spanContext().spanId);
    expect(db?.kind).toBe(SpanKind.CLIENT);
    expect(db?.attributes).toEqual({
      'db.system.name': 'postgresql',
      'db.operation.name': 'UPDATE',
      'db.collection.name': 'jobs',
    });
  });

  it('REQ-274: with no active span a statement opens no span, so idle polls never become traces', async () => {
    const before = collected.spans.length;
    expect(
      await traceDbQuery({ operation: 'SELECT', table: 'jobs' }, () => Promise.resolve('row')),
    ).toBe('row');
    expect(collected.spans.length).toBe(before);
  });

  it('REQ-274: a failed statement keeps its SQLSTATE and never the message', async () => {
    const pgError = Object.assign(new Error('duplicate key value (maya@example.com)'), {
      code: '23505',
    });
    await expect(
      inClaimSpan({ runId: 'run_db2', workflowId: 'wf_db', traceParent: null }, () =>
        traceDbQuery({ operation: 'INSERT', table: 'runs' }, () => Promise.reject(pgError)),
      ),
    ).rejects.toBe(pgError);
    const db = collected.spans.find((s) => s.name === 'INSERT runs');
    expect(db?.status).toEqual({ code: SpanStatusCode.ERROR });
    expect(db?.attributes['db.response.status_code']).toBe('23505');
    expect(db?.attributes['error.type']).toBe('23505');
    expect(JSON.stringify([db?.attributes, db?.events])).not.toContain('example.com');
  });
});
