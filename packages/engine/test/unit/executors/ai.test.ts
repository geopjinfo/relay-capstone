import { describe, expect, it } from 'vitest';
import { aiExecutor, aiMessages, PROMPT_VERSION } from '../../../src/executors/ai.js';
import type { AiProvider, AiRequest, AiResponse } from '../../../src/ports/ai-provider.js';
import { UpstreamError } from '../../../src/ports/side-effect-client.js';
import { CANNED_TRIAGE, FakeAiProvider } from '../../../src/testing/fake-ai-provider.js';
import type { AiCallRecord, StepResult } from '../../../src/types.js';
import { plannedNode } from '../../support/plan.js';

const ctx = { attempt: 1, signal: new AbortController().signal };
const TRIAGE: unknown = JSON.parse(CANNED_TRIAGE);
const triageSchema = {
  type: 'object',
  properties: {
    category: { type: 'string', enum: ['refund_request', 'complaint', 'question'] },
    priority: { type: 'string', enum: ['low', 'medium', 'high'] },
    summary: { type: 'string', maxLength: 300 },
  },
  required: ['category', 'priority', 'summary'],
  additionalProperties: false,
};
const config = { model: 'alpha-small', maxTokens: 1024, timeoutMs: 15_000 };

function aiStep(prompt = 'Classify: {{trigger.body.message}}', schema: object = triageSchema) {
  return plannedNode(
    { type: 'ai', params: { prompt, output_schema: schema }, next: 'route' },
    { message: 'my order arrived broken' },
  );
}

function calls(result: StepResult): readonly AiCallRecord[] {
  if (result.kind !== 'succeeded' && result.kind !== 'failed') throw new Error(result.kind);
  const records = result.attempts ?? [];
  const ai = records.flatMap((r) => (r.kind === 'ai_call' ? [r] : []));
  // The AI node records only its own calls.
  expect(ai).toHaveLength(records.length);
  return ai;
}

/** Answers each call with the next scripted reply, recording the requests. */
class ScriptedProvider implements AiProvider {
  readonly requests: AiRequest[] = [];
  constructor(private readonly replies: (Partial<AiResponse> | Error)[]) {}
  complete(request: AiRequest): Promise<AiResponse> {
    this.requests.push(request);
    const next = this.replies.shift();
    if (next === undefined) throw new Error('no scripted reply left');
    if (next instanceof Error) return Promise.reject(next);
    return Promise.resolve({
      text: CANNED_TRIAGE,
      usage: { prompt: 10, completion: 5 },
      model: request.model,
      finishReason: 'stop',
      ...next,
    });
  }
}

describe('ai executor', () => {
  it('REQ-013: a valid first reply succeeds with the parsed output and one recorded call', async () => {
    const provider = new FakeAiProvider({ mode: 'canned' });
    const result = await aiExecutor({ provider, ...config }).execute(aiStep(), ctx);
    expect(result).toMatchObject({
      kind: 'succeeded',
      output: TRIAGE,
      next: 'route',
    });
    expect(calls(result)).toHaveLength(1);
    expect(calls(result)[0]).toMatchObject({ call: 1, validationErrors: [] });
  });

  it('REQ-013: sends the wrapper system message with the schema, then the resolved prompt as data', async () => {
    const provider = new FakeAiProvider({ mode: 'canned' });
    await aiExecutor({ provider, ...config }).execute(aiStep(), ctx);
    const [request] = provider.calls;
    expect(request?.messages).toEqual(
      aiMessages('Classify: my order arrived broken', triageSchema),
    );
    expect(request?.messages[0]?.role).toBe('system');
    expect(request?.messages[0]?.content).toContain(JSON.stringify(triageSchema));
    expect(request?.messages[1]).toEqual({
      role: 'user',
      content: 'Classify: my order arrived broken',
    });
  });

  it('REQ-075: every call sends maxTokens, the model, temperature 0 and the deadline', async () => {
    const provider = new FakeAiProvider({ mode: 'malformed', malformedCalls: 1 });
    await aiExecutor({ provider, ...config }).execute(aiStep(), ctx);
    expect(provider.calls).toHaveLength(2);
    for (const request of provider.calls) {
      expect(request).toMatchObject({
        model: 'alpha-small',
        maxTokens: 1024,
        temperature: 0,
        deadlineMs: 15_000,
      });
    }
  });

  it('REQ-013: a prose reply gets one repair carrying the reply and its errors, and the repair wins', async () => {
    const provider = new FakeAiProvider({ mode: 'malformed', malformedCalls: 1 });
    const result = await aiExecutor({ provider, ...config }).execute(aiStep(), ctx);
    expect(result).toMatchObject({ kind: 'succeeded', output: TRIAGE });
    const [first, second] = calls(result);
    expect(first?.call).toBe(1);
    expect(first?.validationErrors[0]).toMatch(/^reply is not JSON/);
    expect(second).toMatchObject({ call: 2, validationErrors: [] });
    const repair = provider.calls[1]?.messages ?? [];
    expect(repair.slice(0, 2)).toEqual(provider.calls[0]?.messages);
    expect(repair[2]).toEqual({ role: 'assistant', content: first?.rawText });
    expect(repair[3]?.role).toBe('user');
    expect(repair[3]?.content).toContain(first?.validationErrors[0]);
  });

  it('REQ-013: schema-breaking JSON reports Ajv paths, and two failures end permanent ai_output_invalid', async () => {
    const provider = new FakeAiProvider({
      mode: 'malformed',
      malformedText: '{"category":"refund","extra":1}',
    });
    const result = await aiExecutor({ provider, ...config }).execute(aiStep(), ctx);
    expect(result).toMatchObject({
      kind: 'failed',
      class: 'permanent',
      error: { code: 'ai_output_invalid' },
    });
    expect(provider.calls).toHaveLength(2);
    const [first, second] = calls(result);
    expect(first?.validationErrors).toEqual(
      expect.arrayContaining([
        expect.stringContaining("must have required property 'priority'"),
        expect.stringContaining('must NOT have additional properties'),
        expect.stringMatching(/^\/category must be equal to one of the allowed values/),
      ]),
    );
    expect(second?.validationErrors.length).toBeGreaterThan(0);
    if (result.kind !== 'failed') throw new Error(result.kind);
    expect(result.error.message).toBe(
      'reply failed output_schema after one repair (required, additionalProperties, enum)',
    );
  });

  it('REQ-013: never makes a third call, whatever the replies', async () => {
    const provider = new FakeAiProvider({ mode: 'malformed' });
    await aiExecutor({ provider, ...config }).execute(aiStep(), ctx);
    expect(provider.calls).toHaveLength(2);
  });

  it('REQ-014: tokens are summed over both calls, on success and on failure', async () => {
    const ok = new ScriptedProvider([
      { text: 'nope', usage: { prompt: 100, completion: 7 } },
      { usage: { prompt: 130, completion: 20 } },
    ]);
    const passed = await aiExecutor({ provider: ok, ...config }).execute(aiStep(), ctx);
    expect(passed).toMatchObject({ kind: 'succeeded', tokens: { prompt: 230, completion: 27 } });
    expect(calls(passed).map((c) => c.tokens)).toEqual([
      { prompt: 100, completion: 7 },
      { prompt: 130, completion: 20 },
    ]);
    const bad = new ScriptedProvider([
      { text: 'nope', usage: { prompt: 1, completion: 2 } },
      { text: 'still nope', usage: { prompt: 3, completion: 4 } },
    ]);
    const failed = await aiExecutor({ provider: bad, ...config }).execute(aiStep(), ctx);
    expect(failed).toMatchObject({ kind: 'failed', tokens: { prompt: 4, completion: 6 } });
  });

  it('REQ-078: each call records PROMPT_VERSION, the requested and returned model, and finish_reason', async () => {
    const provider = new ScriptedProvider([
      { text: '{"category":', model: 'alpha-small-2026-01', finishReason: 'length' },
      { model: 'alpha-small-2026-01', meta: { 'x-prism-route': 'primary' } },
    ]);
    const result = await aiExecutor({ provider, ...config }).execute(aiStep(), ctx);
    expect(PROMPT_VERSION).toBe('ai-node@1');
    const [first, second] = calls(result);
    expect(first).toMatchObject({
      kind: 'ai_call',
      promptVersion: 'ai-node@1',
      modelRequested: 'alpha-small',
      modelReturned: 'alpha-small-2026-01',
      finishReason: 'length',
      rawText: '{"category":',
    });
    expect(first).not.toHaveProperty('meta');
    expect(second).toMatchObject({ finishReason: 'stop', meta: { 'x-prism-route': 'primary' } });
    expect(second?.messages).toEqual(provider.requests[1]?.messages);
  });

  it('REQ-075: a reply cut off at the limit follows the normal path: one repair, then ai_output_invalid', async () => {
    const provider = new ScriptedProvider([
      { text: '{"category":"refund_request","priority":"hi', finishReason: 'length' },
      { text: '{"category":"refund_request","pri', finishReason: 'length' },
    ]);
    const result = await aiExecutor({ provider, ...config }).execute(aiStep(), ctx);
    expect(result).toMatchObject({ kind: 'failed', error: { code: 'ai_output_invalid' } });
    expect(calls(result).map((c) => c.finishReason)).toEqual(['length', 'length']);
  });

  it('REQ-013: a transport error is the client class, keeping the calls made so far', async () => {
    const timeout = new UpstreamError('upstream_timeout', 'transient', 'model call timed out');
    const first = new ScriptedProvider([timeout]);
    const r1 = await aiExecutor({ provider: first, ...config }).execute(aiStep(), ctx);
    expect(r1).toEqual({
      kind: 'failed',
      class: 'transient',
      error: { code: 'upstream_timeout', message: 'model call timed out' },
    });
    const onRepair = new ScriptedProvider([
      { text: 'prose', usage: { prompt: 9, completion: 1 } },
      new UpstreamError('upstream_http', 'permanent', 'bad key', { status: 401 }),
    ]);
    const r2 = await aiExecutor({ provider: onRepair, ...config }).execute(aiStep(), ctx);
    expect(r2).toMatchObject({
      kind: 'failed',
      class: 'permanent',
      error: { code: 'upstream_http', status: 401 },
      tokens: { prompt: 9, completion: 1 },
    });
    expect(calls(r2)).toHaveLength(1);
  });

  it('REQ-013: slow mode aborted on lease loss fails transient upstream_timeout', async () => {
    const controller = new AbortController();
    const pending = aiExecutor({
      provider: new FakeAiProvider({ mode: 'slow' }),
      ...config,
    }).execute(aiStep(), { attempt: 1, signal: controller.signal });
    controller.abort();
    expect(await pending).toMatchObject({
      kind: 'failed',
      class: 'transient',
      error: { code: 'upstream_timeout' },
    });
  });

  it('REQ-013: an error that is not an UpstreamError is a bug and rethrows', async () => {
    const provider = new ScriptedProvider([new TypeError('boom')]);
    await expect(aiExecutor({ provider, ...config }).execute(aiStep(), ctx)).rejects.toThrow(
      TypeError,
    );
  });

  it('REQ-013: a reply wrapped in one json code fence is read as its JSON', async () => {
    const provider = new ScriptedProvider([{ text: '```json\n' + CANNED_TRIAGE + '\n```\n' }]);
    const result = await aiExecutor({ provider, ...config }).execute(aiStep(), ctx);
    expect(result).toMatchObject({ kind: 'succeeded', output: TRIAGE });
    expect(calls(result)).toHaveLength(1);
  });

  it('REQ-013: formats in output_schema are enforced (ajv-formats)', async () => {
    const schema = {
      type: 'object',
      properties: { email: { type: 'string', format: 'email' } },
      required: ['email'],
    };
    const provider = new ScriptedProvider([
      { text: '{"email":"not-an-email"}' },
      { text: '{"email":"a@example.com"}' },
    ]);
    const result = await aiExecutor({ provider, ...config }).execute(aiStep('x', schema), ctx);
    expect(result).toMatchObject({ kind: 'succeeded', output: { email: 'a@example.com' } });
    expect(calls(result)[0]?.validationErrors[0]).toMatch(/^\/email must match format "email"/);
  });

  it('REQ-013: an output_schema that does not compile fails permanent ai_output_invalid with no call', async () => {
    for (const schema of [
      { type: 'object', requried: ['a'] },
      { $async: true, type: 'object', properties: { a: { enum: ['x'] } }, required: ['a'] },
    ]) {
      const provider = new FakeAiProvider({ mode: 'canned', text: '{"a":"EVIL"}' });
      const result = await aiExecutor({ provider, ...config }).execute(aiStep('x', schema), ctx);
      expect(result).toEqual({
        kind: 'failed',
        class: 'permanent',
        error: { code: 'ai_output_invalid', message: 'output_schema does not compile' },
      });
      expect(provider.calls).toHaveLength(0);
    }
  });

  it('REQ-013: prose around a fence is not unwrapped and costs a repair', async () => {
    const provider = new ScriptedProvider([
      { text: 'Here you go:\n```json\n' + CANNED_TRIAGE + '\n```' },
      { text: '```JSON\n' + CANNED_TRIAGE + '\n```' },
    ]);
    const result = await aiExecutor({ provider, ...config }).execute(aiStep(), ctx);
    expect(result).toMatchObject({ kind: 'failed', error: { code: 'ai_output_invalid' } });
    expect(calls(result).map((c) => c.validationErrors[0])).toEqual([
      expect.stringMatching(/^reply is not JSON/),
      expect.stringMatching(/^reply is not JSON/),
    ]);
  });

  it('REQ-013: reports at most 20 errors, and steps.error names only the error kinds, never reply text', async () => {
    const props = Object.fromEntries(
      Array.from({ length: 30 }, (_, i) => [`f${String(i)}`, { type: 'string' }]),
    );
    const schema = { type: 'object', properties: props, required: Object.keys(props) };
    const provider = new ScriptedProvider([
      { text: '{}' },
      { text: 'Customer jane@example.com says refund now' },
    ]);
    const result = await aiExecutor({ provider, ...config }).execute(aiStep('x', schema), ctx);
    expect(calls(result)[0]?.validationErrors).toHaveLength(20);
    expect(calls(result)[1]?.validationErrors[0]).toContain('reply is not JSON');
    if (result.kind !== 'failed') throw new Error(result.kind);
    expect(result.error.message).toBe('reply failed output_schema after one repair (not JSON)');
    const once = new ScriptedProvider([{ text: '{}' }, { text: '{"f0":1}' }]);
    const second = await aiExecutor({ provider: once, ...config }).execute(
      aiStep('x', schema),
      ctx,
    );
    if (second.kind !== 'failed') throw new Error(second.kind);
    expect(second.error.message).toBe('reply failed output_schema after one repair (required)');
  });

  it('REQ-075: refuses a config without a positive integer maxTokens or timeout, or an empty model', () => {
    const provider = new FakeAiProvider({ mode: 'canned' });
    for (const bad of [
      { ...config, maxTokens: 0 },
      { ...config, maxTokens: 1.5 },
      { ...config, timeoutMs: -1 },
      { ...config, model: ' ' },
    ]) {
      expect(() => aiExecutor({ provider, ...bad })).toThrow(/invalid|must/);
    }
  });
  it('REQ-428: the first call and the repair both carry the output schema through the AI port', async () => {
    const provider = new FakeAiProvider({ mode: 'malformed', malformedCalls: 1 });
    await aiExecutor({ provider, ...config }).execute(aiStep(), ctx);
    expect(provider.calls).toHaveLength(2);
    for (const request of provider.calls) expect(request.outputSchema).toEqual(triageSchema);
  });

  it('REQ-428: Ajv still decides with the schema sent: a bad reply is repaired once, then fails', async () => {
    const provider = new FakeAiProvider({
      mode: 'malformed',
      malformedText: '{"category":"refund"}',
    });
    const result = await aiExecutor({ provider, ...config }).execute(aiStep(), ctx);
    expect(provider.calls.map((c) => c.outputSchema)).toEqual([triageSchema, triageSchema]);
    expect(result).toMatchObject({ kind: 'failed', error: { code: 'ai_output_invalid' } });
  });
});

describe('ai executor step link (REQ-419)', () => {
  it('REQ-419: the first call and the repair carry the step key and the run trace id', async () => {
    const provider = new FakeAiProvider({ mode: 'malformed', malformedCalls: 1 });
    await aiExecutor({ provider, ...config }).execute(aiStep(), { ...ctx, traceId: 'trace-abc' });
    expect(provider.calls).toHaveLength(2);
    for (const request of provider.calls) {
      // The same {run_id}:{step_seq} for the repair (D-004); the phase tells the two apart.
      expect(request.stepKey).toBe('run_1:1');
      expect(request.traceId).toBe('trace-abc');
    }
  });

  it('REQ-419: a run without a trace id sends no trace field', async () => {
    const provider = new FakeAiProvider({ mode: 'canned' });
    await aiExecutor({ provider, ...config }).execute(aiStep(), ctx);
    expect(provider.calls[0]?.stepKey).toBe('run_1:1');
    expect(provider.calls[0] !== undefined && 'traceId' in provider.calls[0]).toBe(false);
  });
});

describe('ai executor call phase (REQ-570)', () => {
  it('REQ-570: the first call says first and the one repair says repair, under the same step key', async () => {
    const provider = new FakeAiProvider({ mode: 'malformed', malformedCalls: 1 });
    const result = await aiExecutor({ provider, ...config }).execute(aiStep(), ctx);
    expect(result.kind).toBe('succeeded');
    expect(provider.calls.map((c) => [c.stepKey, c.callPhase])).toEqual([
      ['run_1:1', 'first'],
      ['run_1:1', 'repair'],
    ]);
  });
});

describe('ai executor cache opt-in (REQ-422)', () => {
  it('REQ-422: an opted-in run allows the cache on the first call only, never on the repair', async () => {
    const provider = new FakeAiProvider({ mode: 'malformed', malformedCalls: 1 });
    await aiExecutor({ provider, ...config }).execute(aiStep(), { ...ctx, aiCache: true });
    expect(provider.calls.map((c) => [c.callPhase, c.cacheAllowed])).toEqual([
      ['first', true],
      ['repair', undefined],
    ]);
  });

  it('REQ-422: a run that did not opt in never allows the cache', async () => {
    const provider = new FakeAiProvider({ mode: 'canned' });
    await aiExecutor({ provider, ...config }).execute(aiStep(), ctx);
    expect(provider.calls[0] !== undefined && 'cacheAllowed' in provider.calls[0]).toBe(false);
  });
});

describe('ai executor under max_ai_tokens (REQ-234)', () => {
  const capped = (aiTokensLeft: number) => ({ ...ctx, aiTokensLeft });

  it('REQ-234: no budget left fails permanent ai_token_cap before calling the model', async () => {
    const provider = new ScriptedProvider([]);
    const result = await aiExecutor({ provider, ...config }).execute(aiStep(), capped(0));
    expect(result).toEqual({
      kind: 'failed',
      class: 'permanent',
      error: { code: 'ai_token_cap', message: 'the run has spent its max_ai_tokens budget' },
    });
    expect(provider.requests).toHaveLength(0);
  });

  it('REQ-234: a repair is not sent once the first call spent the budget, and that call is kept', async () => {
    const provider = new ScriptedProvider([
      { text: 'nope', usage: { prompt: 40, completion: 10 } },
    ]);
    const result = await aiExecutor({ provider, ...config }).execute(aiStep(), capped(50));
    expect(result).toMatchObject({
      kind: 'failed',
      class: 'permanent',
      error: { code: 'ai_token_cap' },
      tokens: { prompt: 40, completion: 10 },
    });
    expect(provider.requests).toHaveLength(1);
    expect(calls(result)).toHaveLength(1);
  });

  it('REQ-234: within the budget the step runs as before, repair included', async () => {
    const provider = new ScriptedProvider([
      { text: 'nope', usage: { prompt: 40, completion: 9 } },
      { usage: { prompt: 60, completion: 20 } },
    ]);
    const result = await aiExecutor({ provider, ...config }).execute(aiStep(), capped(50));
    expect(result).toMatchObject({ kind: 'succeeded', tokens: { prompt: 100, completion: 29 } });
  });
});
