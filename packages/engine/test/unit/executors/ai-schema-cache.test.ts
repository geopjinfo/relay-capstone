import { describe, expect, it, vi } from 'vitest';
import { aiExecutor } from '../../../src/executors/ai.js';
import type * as JsonSchema from '../../../src/schema/json-schema.js';
import { createAjv } from '../../../src/schema/json-schema.js';
import { FakeAiProvider } from '../../../src/testing/fake-ai-provider.js';
import { plannedNode } from '../../support/plan.js';

vi.mock('../../../src/schema/json-schema.js', async (importOriginal) => {
  const actual = await importOriginal<typeof JsonSchema>();
  return { ...actual, createAjv: vi.fn(actual.createAjv) };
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
    vi.mocked(createAjv).mockClear();
    await ai.execute(step(a), ctx);
    await ai.execute(step(structuredClone(a)), ctx);
    await ai.execute(step(b), ctx);
    await ai.execute(step(a), ctx);
    expect(vi.mocked(createAjv)).toHaveBeenCalledTimes(2);
  });
});
