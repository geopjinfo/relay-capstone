import { readFileSync } from 'node:fs';
import { loadCatalogs, type AiProvider, type AiRequest, type AiResponse } from '@relay/engine';
import { describe, expect, it } from 'vitest';
import { bindCompiler, labelledCompile } from '../../../src/services/compile-binding.js';

const packRaw: unknown = JSON.parse(
  readFileSync(new URL('../../../../../pack/data/node_catalog.json', import.meta.url), 'utf8'),
);

const AI = {
  mode: 'direct' as const,
  recordTo: null,
  questions: false,
  baseUrl: 'http://model.test/v1',
  model: 'm',
  apiKey: 'k',
  timeoutMs: 1_000,
  maxTokens: 64,
};
const NO_LABEL = (): undefined => undefined;
const IDENTITY = { id: 'wf_t', name: 't', webhookSecret: 'whsec_t' };

class Recorder implements AiProvider {
  readonly calls: AiRequest[] = [];
  complete(request: AiRequest): Promise<AiResponse> {
    this.calls.push(request);
    const text = JSON.stringify({ kind: 'refusal', reason: 'No.', missing_capabilities: ['x'] });
    return Promise.resolve({
      text,
      usage: { prompt: 1, completion: 1 },
      model: 'm',
      finishReason: 'stop',
    });
  }
}

async function systemPromptFor(extension: boolean): Promise<string> {
  const catalogs = loadCatalogs(packRaw, {
    extension,
    extensionFile: {
      triggers: [],
      nodes: [
        {
          type: 'payout',
          description: 'Sends money.',
          side_effect: true,
          requires_approval: true,
          params: { payee: { type: 'string', required: true } },
          output: {},
        },
      ],
    },
    extensionTypes: { nodes: ['payout'], triggers: [] },
  });
  const recorder = new Recorder();
  const { compile } = bindCompiler(AI, catalogs, () => recorder, NO_LABEL);
  if (compile === undefined) throw new Error('expected a compiler');
  await compile('Pay the vendor.', IDENTITY);
  return recorder.calls[0]?.messages[0]?.content ?? '';
}

describe('api compiler wiring (REQ-560)', () => {
  it('REQ-560: the api compiler offers the extension catalog when one is loaded, and not otherwise', async () => {
    const on = await systemPromptFor(true);
    expect(on).toContain('- payout [side effect, requires approval]');
    expect(on).toContain('order_action or payout');
    const off = await systemPromptFor(false);
    expect(off).not.toContain('payout');
  });

  it('REQ-328: NL_COMPILER_QUESTIONS reaches the compiler, which then asks for questions', async () => {
    const catalogs = loadCatalogs(packRaw, { extension: false });
    for (const questions of [false, true]) {
      const recorder = new Recorder();
      const { compile } = bindCompiler({ ...AI, questions }, catalogs, () => recorder, NO_LABEL);
      if (compile === undefined) throw new Error('expected a compiler');
      await compile('Tell the team.', IDENTITY);
      const prompt = recorder.calls[0]?.messages[0]?.content ?? '';
      expect(prompt.includes('ask about it in questions')).toBe(questions);
    }
  });

  it('REQ-107: no compiler when NL_COMPILER_ENABLED is off', () => {
    expect(
      bindCompiler(
        null,
        loadCatalogs(packRaw, { extension: false }),
        () => new Recorder(),
        NO_LABEL,
      ),
    ).toEqual({});
  });
});

describe('recorded compiler answers (REQ-551)', () => {
  const REFUSAL = JSON.stringify({ kind: 'refusal', reason: 'No.', missing_capabilities: ['x'] });
  const answer = (label?: string): AiResponse => ({
    text: REFUSAL,
    usage: { prompt: 1, completion: 1 },
    model: 'm',
    finishReason: 'stop',
    ...(label === undefined ? {} : { meta: { 'x-relay-recorded': label } }),
  });
  const labelOf = (r: AiResponse): string | undefined => r.meta?.['x-relay-recorded'];
  const signal = new AbortController().signal;
  const REQUEST: AiRequest = {
    model: 'm',
    messages: [{ role: 'user', content: 'hi' }],
    temperature: 0,
    maxTokens: 8,
    deadlineMs: 1_000,
  };
  const refusal = {
    kind: 'refusal' as const,
    reason: 'No.',
    missing_capabilities: [],
    attempts: 1,
  };

  it('REQ-551: a replayed answer labels the compile result with its recording', async () => {
    const ai: AiProvider = { complete: () => Promise.resolve(answer('Recorded on m, 2026-12-01')) };
    const out = await labelledCompile(ai, labelOf, async (seen) => {
      await seen.complete(REQUEST, signal);
      return refusal;
    });
    expect(out).toEqual({ ...refusal, recorded: 'Recorded on m, 2026-12-01' });
  });

  it('REQ-551: a live answer carries no label, and after a repair the last answer decides', async () => {
    const live: AiProvider = { complete: () => Promise.resolve(answer()) };
    expect(await labelledCompile(live, labelOf, () => Promise.resolve(refusal))).toEqual(refusal);
    const answers = [answer('Recorded on m, 2026-12-01'), answer()];
    const mixed: AiProvider = { complete: () => Promise.resolve(answers.shift() ?? answer()) };
    const out = await labelledCompile(mixed, labelOf, async (seen) => {
      await seen.complete(REQUEST, signal);
      await seen.complete(REQUEST, signal);
      return refusal;
    });
    expect(out).toEqual(refusal);
  });

  it('REQ-551: the bound compiler passes its answers through the label reader', async () => {
    const recorded: AiProvider = {
      complete: () => Promise.resolve(answer('Recorded on m, 2026-12-01')),
    };
    const { compile } = bindCompiler(
      AI,
      loadCatalogs(packRaw, { extension: false }),
      () => recorded,
      labelOf,
    );
    if (compile === undefined) throw new Error('expected a compiler');
    const out = await compile('Pay the vendor.', IDENTITY);
    expect(out.kind).toBe('refusal');
    expect(out.recorded).toBe('Recorded on m, 2026-12-01');
  });
});
