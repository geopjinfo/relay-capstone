import { mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { recordingLine } from '@relay/clients';
import type { AiRequest } from '@relay/engine';
import { describe, expect, it } from 'vitest';
import { aiProviderFor } from '../../src/compose.js';
import { createLogger } from '../../src/observability/logger.js';
import { ConfigError, loadWorkerConfig } from '../../src/config.js';

// Recorded answers on the worker (REQ-551): `AI_PROVIDER=recorded` replays a recordings file,
// a direct worker with AI_RECORD_TO records one, and the graded profile refuses the mode.

const BASE = {
  DATABASE_URL: 'postgres://relay:relay@localhost:5432/relay',
  AI_MODEL: 'openai/gpt-6-luna',
  AI_API_KEY: 'unused-key',
};
const PROD = { ...BASE, RELAY_PROFILE: 'production', NODE_ENV: 'production' };
const signal = new AbortController().signal;
const LOG = createLogger(loadWorkerConfig(BASE).log);
const request: AiRequest = {
  model: 'openai/gpt-6-luna',
  messages: [{ role: 'user', content: 'Triage: parcel stuck' }],
  temperature: 0,
  maxTokens: 64,
  deadlineMs: 5_000,
};
const answer = {
  text: '{"category":"shipping"}',
  usage: { prompt: 9, completion: 4 },
  model: 'openai/gpt-6-luna',
  finishReason: 'stop',
};

function variablesFor(env: Record<string, string>): readonly string[] {
  try {
    loadWorkerConfig(env);
  } catch (err) {
    if (err instanceof ConfigError) return err.variables;
    throw err;
  }
  return [];
}

describe('recorded answers on the worker (REQ-551)', () => {
  it('REQ-551: the graded profile refuses recording too, and a replay is never booked as spend', () => {
    const recordTo = {
      AI_PROVIDER: 'direct',
      AI_BASE_URL: 'https://api.openai.com/v1',
      AI_MODEL: 'gpt-6-luna',
      AI_RECORD_TO: '/tmp/a.jsonl',
    };
    expect(variablesFor({ ...BASE, ...recordTo })).toEqual(['AI_RECORD_TO']);
    const recorded = { AI_PROVIDER: 'recorded', AI_RECORDINGS_FILE: '/data/answers.jsonl' };
    expect(variablesFor({ ...PROD, ...recorded, RELAY_COST_LEDGER: 'true' })).toEqual([
      'RELAY_COST_LEDGER',
    ]);
  });

  it('REQ-551: the graded profile refuses AI_PROVIDER=recorded', () => {
    const recorded = { AI_PROVIDER: 'recorded', AI_RECORDINGS_FILE: '/data/answers.jsonl' };
    expect(variablesFor({ ...BASE, ...recorded })).toEqual(['AI_PROVIDER']);
    expect(variablesFor({ ...BASE, RELAY_PROFILE: 'graded', ...recorded })).toEqual([
      'AI_PROVIDER',
    ]);
    expect(variablesFor({ ...PROD, ...recorded })).toEqual([]);
  });

  it('REQ-551: recorded needs a recordings file, and recording needs a direct worker', () => {
    expect(variablesFor({ ...PROD, AI_PROVIDER: 'recorded' })).toEqual(['AI_RECORDINGS_FILE']);
    expect(variablesFor({ ...PROD, AI_RECORDINGS_FILE: '/data/answers.jsonl' })).toEqual([
      'AI_RECORDINGS_FILE',
    ]);
    expect(variablesFor({ ...PROD, AI_PROVIDER: 'prism', AI_RECORD_TO: '/tmp/a.jsonl' })).toContain(
      'AI_RECORD_TO',
    );
    const direct = loadWorkerConfig({
      ...PROD,
      AI_PROVIDER: 'direct',
      AI_BASE_URL: 'https://api.openai.com/v1',
      AI_MODEL: 'gpt-6-luna',
      AI_RECORD_TO: '/tmp/a.jsonl',
    });
    expect(direct.ai.recordTo).toBe('/tmp/a.jsonl');
    expect(loadWorkerConfig(BASE).ai).toMatchObject({ recordingsFile: null, recordTo: null });
  });

  it('REQ-551: a recorded worker replays the file and labels the answer; an unknown prompt fails', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'recorded-'));
    const file = join(dir, 'answers.jsonl');
    writeFileSync(file, recordingLine(request, answer, new Date('2026-12-08T00:00:00Z')));
    const provider = aiProviderFor(
      loadWorkerConfig({ ...PROD, AI_PROVIDER: 'recorded', AI_RECORDINGS_FILE: file }),
      LOG,
    );
    expect(await provider.complete(request, signal)).toMatchObject({
      text: answer.text,
      meta: { 'x-relay-recorded': 'Recorded on openai/gpt-6-luna, 2026-12-08' },
    });
    const other = { ...request, messages: [{ role: 'user' as const, content: 'Other' }] };
    await expect(provider.complete(other, signal)).rejects.toMatchObject({
      class: 'permanent',
      status: 404,
    });
  });

  it('REQ-551: a broken recordings file stops the worker at start', () => {
    const dir = mkdtempSync(join(tmpdir(), 'recorded-'));
    const file = join(dir, 'answers.jsonl');
    writeFileSync(file, 'not json\n{}\n');
    const config = loadWorkerConfig({ ...PROD, AI_PROVIDER: 'recorded', AI_RECORDINGS_FILE: file });
    expect(() => aiProviderFor(config, LOG)).toThrow(ConfigError);
    expect(() => aiProviderFor(config, LOG)).toThrow('AI_RECORDINGS_FILE: line 1 is not JSON');
    const missing = loadWorkerConfig({
      ...PROD,
      AI_PROVIDER: 'recorded',
      AI_RECORDINGS_FILE: join(dir, 'none.jsonl'),
    });
    expect(() => aiProviderFor(missing, LOG)).toThrow('AI_RECORDINGS_FILE: cannot be read');
    const unwritable = loadWorkerConfig({
      ...PROD,
      AI_PROVIDER: 'direct',
      AI_BASE_URL: 'https://api.openai.com/v1',
      AI_MODEL: 'gpt-6-luna',
      AI_RECORD_TO: join(dir, 'no-such-dir', 'a.jsonl'),
    });
    expect(() => aiProviderFor(unwritable, LOG)).toThrow('AI_RECORD_TO: cannot be written');
  });

  it('REQ-551: a direct worker with AI_RECORD_TO appends each answer, and replays it after', async () => {
    const server = createServer((_req, res) => {
      res.setHeader('content-type', 'application/json');
      res.end(
        JSON.stringify({
          model: 'gpt-6-luna',
          choices: [
            { message: { role: 'assistant', content: answer.text }, finish_reason: 'stop' },
          ],
          usage: { prompt_tokens: 9, completion_tokens: 4 },
        }),
      );
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const address = server.address();
    const port = typeof address === 'object' && address !== null ? address.port : 0;
    try {
      const dir = mkdtempSync(join(tmpdir(), 'recorded-'));
      const file = join(dir, 'answers.jsonl');
      // A file made earlier with looser rights is tightened at start, and the answer a crash cut
      // short is dropped so the next one doesn't join it.
      writeFileSync(file, '{"key":"cut sho', { mode: 0o644 });
      const live = aiProviderFor(
        loadWorkerConfig({
          ...PROD,
          AI_PROVIDER: 'direct',
          AI_BASE_URL: `http://127.0.0.1:${String(port)}/v1`,
          AI_MODEL: 'gpt-6-luna',
          AI_RECORD_TO: file,
        }),
        LOG,
      );
      expect(await live.complete(request, signal)).toMatchObject({ text: answer.text });
      expect(readFileSync(file, 'utf8').trim().split('\n')).toHaveLength(1);
      // Only its owner can read what the model said.
      expect(statSync(file).mode & 0o777).toBe(0o600);
      const replay = aiProviderFor(
        loadWorkerConfig({ ...PROD, AI_PROVIDER: 'recorded', AI_RECORDINGS_FILE: file }),
        LOG,
      );
      expect(await replay.complete(request, signal)).toMatchObject({
        text: answer.text,
        model: 'gpt-6-luna',
      });
    } finally {
      server.close();
    }
  });
});
