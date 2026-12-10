import { pino } from 'pino';
import { describe, expect, it } from 'vitest';
import type { OperatorUsage } from '@relay/db';
import { UpstreamError, type AiResponse } from '@relay/engine';
import type { DraftIdentity } from '@relay/nl-compiler';
import type { ApiConfig } from '../../../src/config.js';
import { createCompileService, type CompileFn } from '../../../src/services/compile-service.js';
import {
  AiKeyRequiredError,
  gatedCompile,
  operatorKeySpendFor,
  type OperatorKeyGate,
} from '../../../src/services/operator-ai-key.js';

// REQ-754 part two (D-2235): the api's NL compiler spends the operator's key in multi mode only on
// a plan that grants it, refusing with ai_key_required, and books every answer it was given.

const log = pino({ level: 'silent' });
const identity: DraftIdentity = { id: 'wf_nl_000000000001', name: 'n', webhookSecret: 'whsec_x' };
const answer = (prompt: number): AiResponse => ({
  text: '{}',
  usage: { prompt, completion: 5 },
  model: 'gpt-6-luna-2026',
  finishReason: 'stop',
});

function gate(granted: boolean) {
  const booked: OperatorUsage[] = [];
  const g: OperatorKeyGate = {
    granted: () => Promise.resolve(granted),
    book: (u) => {
      booked.push(u);
      return Promise.resolve();
    },
  };
  return { g, booked };
}

const direct = {
  mode: 'direct',
  baseUrl: 'https://model.example/v1',
  model: 'gpt-6-luna',
  apiKey: 'sk-test-placeholder',
  timeoutMs: 1_000,
  maxTokens: 100,
  recordTo: null,
  questions: false,
} as const;

describe("the api's operator key gate (REQ-754 part two)", () => {
  it('REQ-754: only multi mode gates, and only a live compiler and the openai embedder spend the key', () => {
    const embeddings = (p: 'mock' | 'openai') =>
      ({
        EMBEDDINGS_PROVIDER: p,
        EMBEDDINGS_SEND_DIMENSIONS: true,
        EMBEDDINGS_TIMEOUT_MS: 30_000,
      }) satisfies NonNullable<ApiConfig['embeddings']>;
    expect(
      operatorKeySpendFor({
        tenancy: 'single',
        compilerAi: direct,
        embeddings: embeddings('openai'),
      }),
    ).toBeNull();
    expect(
      operatorKeySpendFor({
        tenancy: 'multi',
        compilerAi: direct,
        embeddings: embeddings('openai'),
      }),
    ).toEqual({ compileModel: 'gpt-6-luna', embeddings: true });
    expect(
      operatorKeySpendFor({
        tenancy: 'multi',
        compilerAi: { ...direct, mode: 'recorded', recordingsFile: 'r.jsonl' },
        embeddings: embeddings('mock'),
      }),
    ).toEqual({ compileModel: null, embeddings: false });
  });

  it('REQ-754: without the grant the compiler is never called and the service answers ai_key_required', async () => {
    let called = 0;
    const inner: CompileFn = () => {
      called += 1;
      return Promise.reject(new Error('never called'));
    };
    const { g, booked } = gate(false);
    const service = createCompileService({
      compile: gatedCompile(inner, g, 'gpt-6-luna'),
      workflows: { create: () => Promise.reject(new Error('never called')) },
    });
    const res = await service.compile('Post a note.', log, {
      actorType: 'api_key',
      actorId: 'key_1',
      channel: 'api',
      requestId: null,
      traceId: null,
    });
    expect(res).toMatchObject({ ok: false, error: { code: 'ai_key_required' } });
    expect(called).toBe(0);
    expect(booked).toEqual([]);
  });

  it("REQ-754: on a granted plan each answer is booked, a failed compile's included", async () => {
    const inner: CompileFn = (_d, _id, onAnswer) => {
      onAnswer?.(answer(100));
      onAnswer?.(answer(40));
      return Promise.reject(new UpstreamError('upstream_timeout', 'transient', 'slow'));
    };
    const { g, booked } = gate(true);
    await expect(gatedCompile(inner, g, 'gpt-6-luna')('d', identity)).rejects.toBeInstanceOf(
      UpstreamError,
    );
    expect(booked.map((b) => [b.origin, b.ref, b.model, b.modelRequested, b.promptTokens])).toEqual(
      [
        ['compile', identity.id, 'gpt-6-luna-2026', 'gpt-6-luna', 100],
        ['compile', identity.id, 'gpt-6-luna-2026', 'gpt-6-luna', 40],
      ],
    );
    expect(new AiKeyRequiredError('x').message).toContain('operator_ai_key');
  });
});
