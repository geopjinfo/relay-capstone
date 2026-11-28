import { describe, expect, it, vi } from 'vitest';
import { aiExecutor } from '../../../src/executors/ai.js';
import type * as JsonSchema from '../../../src/schema/json-schema.js';
import { compileOutputSchema } from '../../../src/schema/json-schema.js';
import { FakeAiProvider } from '../../../src/testing/fake-ai-provider.js';
import { plannedNode } from '../../support/plan.js';

vi.mock('../../../src/schema/json-schema.js', async (importOriginal) => {
  const actual = await importOriginal<typeof JsonSchema>();
  return { ...actual, compileOutputSchema: vi.fn(actual.compileOutputSchema) };
});

const ctx = { attempt: 1, signal: new AbortController().signal };
const config = { model: 'alpha-small', maxTokens: 1024, timeoutMs: 15_000 };

function step(schema: object) {
  return plannedNode({ type: 'ai', params: { prompt: 'x', output_schema: schema } });
}

describe('ai executor schema cache', () => {
  it('REQ-013: compiles each output_schema once and reuses it for later steps and runs', async () => {
    const ai = aiExecutor({
      provider: new FakeAiProvider({ mode: 'canned', text: '{"ok":true}' }),
      ...config,
    });
    const a = { type: 'object', properties: { ok: { type: 'boolean' } } };
    const b = { type: 'object', properties: { ok: { const: true } } };
    vi.mocked(compileOutputSchema).mockClear();
    await ai.execute(step(a), ctx);
    await ai.execute(step(structuredClone(a)), ctx);
    await ai.execute(step(b), ctx);
    await ai.execute(step(a), ctx);
    expect(vi.mocked(compileOutputSchema)).toHaveBeenCalledTimes(2);
  });

  // About 130 Ajv compiles: CPU-bound, so it gets room when the whole suite runs at once.
  it('REQ-013: keeps at most 128 schemas, dropping the oldest first', async () => {
    const ai = aiExecutor({
      provider: new FakeAiProvider({ mode: 'canned', text: '{"ok":true}' }),
      ...config,
    });
    const schema = (n: number) => ({ type: 'object', properties: { [`p${String(n)}`]: {} } });
    vi.mocked(compileOutputSchema).mockClear();
    for (let n = 0; n <= 128; n++) await ai.execute(step(schema(n)), ctx);
    expect(vi.mocked(compileOutputSchema)).toHaveBeenCalledTimes(129);
    // 1 and 128 stayed; 0 was the oldest, so it was dropped and compiles again.
    await ai.execute(step(schema(1)), ctx);
    await ai.execute(step(schema(128)), ctx);
    expect(vi.mocked(compileOutputSchema)).toHaveBeenCalledTimes(129);
    await ai.execute(step(schema(0)), ctx);
    expect(vi.mocked(compileOutputSchema)).toHaveBeenCalledTimes(130);
  }, 30_000);
});
