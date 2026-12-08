import { trace } from '@opentelemetry/api';
import { describe, expect, it } from 'vitest';
import type { AiProvider } from '@relay/engine';
import { startTracing, tracedAiProvider } from '../../../src/observability/tracing.js';
import { spanCollector } from '../../support/span-collector.js';

describe('REQ-377: tracing off', () => {
  it('REQ-377: with tracing off a model call records no span, even with capture asked for', async () => {
    const collected = spanCollector();
    const tracing = startTracing({
      enabled: false,
      endpoint: 'http://localhost:4318',
      serviceName: 'relay-worker-off-test',
      spanProcessor: collected.processor,
    });
    let recording: boolean | undefined;
    const inner: AiProvider = {
      complete: () => {
        recording = trace.getActiveSpan()?.isRecording();
        return Promise.resolve({
          text: 'customer@example.com',
          usage: { prompt: 1, completion: 1 },
          model: 'm',
          finishReason: 'stop',
        });
      },
    };
    const answer = await tracedAiProvider(inner, {
      provider: 'direct',
      baseUrl: 'https://api.example.test/v1',
      captureContent: true,
    }).complete(
      { model: 'm', messages: [], temperature: 0, maxTokens: 8, deadlineMs: 1_000 },
      new AbortController().signal,
    );
    expect(answer.text).toBe('customer@example.com');
    expect(recording).not.toBe(true);
    expect(collected.spans).toEqual([]);
    await tracing.shutdown();
  });
});
