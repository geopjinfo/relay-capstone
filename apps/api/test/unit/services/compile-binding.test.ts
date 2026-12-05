import { readFileSync } from 'node:fs';
import { loadCatalogs, type AiProvider, type AiRequest, type AiResponse } from '@relay/engine';
import { describe, expect, it } from 'vitest';
import { bindCompiler } from '../../../src/services/compile-binding.js';

const packRaw: unknown = JSON.parse(
  readFileSync(new URL('../../../../../pack/data/node_catalog.json', import.meta.url), 'utf8'),
);

const AI = {
  baseUrl: 'http://model.test/v1',
  model: 'm',
  apiKey: 'k',
  timeoutMs: 1_000,
  maxTokens: 64,
};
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
  const { compile } = bindCompiler(AI, catalogs, () => recorder);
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

  it('REQ-107: no compiler when NL_COMPILER_ENABLED is off', () => {
    expect(
      bindCompiler(null, loadCatalogs(packRaw, { extension: false }), () => new Recorder()),
    ).toEqual({});
  });
});
