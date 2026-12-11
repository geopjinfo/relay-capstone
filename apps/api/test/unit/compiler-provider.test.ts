import type * as NodeFs from 'node:fs';
import { chmodSync, mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { recordingLine } from '@relay/clients';
import type { AiRequest } from '@relay/engine';
import { describe, expect, it, vi } from 'vitest';
import { compilerProviderFor, recordedLabelOf } from '../../src/compiler-provider.js';
import { ConfigError, loadApiConfig } from '../../src/config.js';
import { createLogger } from '../../src/observability/logger.js';

// The api compiler's model with recorded answers (REQ-551): the same file format and checks as
// the worker's, so one recordings file can hold both.

// NTFS keeps no POSIX mode bits, so on Windows the test also checks the mode the opener asked for.
vi.mock('node:fs', async (importOriginal) => {
  const fs = await importOriginal<typeof NodeFs>();
  return { ...fs, chmodSync: vi.fn(fs.chmodSync) };
});

const LOG = createLogger(
  loadApiConfig({
    DATABASE_URL: 'postgres://relay:relay@localhost:5432/relay',
    RELAY_DEMO_TOKEN: 'change-me',
  }).log,
);
const signal = new AbortController().signal;
const request: AiRequest = {
  model: 'openai/gpt-6-luna',
  messages: [{ role: 'user', content: 'Refund an order after a manager approves.' }],
  temperature: 0,
  maxTokens: 64,
  deadlineMs: 5_000,
};
const answer = {
  text: '{"kind":"refusal","reason":"No.","missing_capabilities":[]}',
  usage: { prompt: 9, completion: 4 },
  model: 'openai/gpt-6-luna',
  finishReason: 'stop',
};
const recorded = (recordingsFile: string) =>
  ({
    mode: 'recorded',
    model: 'openai/gpt-6-luna',
    recordingsFile,
    timeoutMs: 1_000,
    maxTokens: 64,
    questions: false,
  }) as const;
const direct = (baseUrl: string, recordTo: string) =>
  ({
    mode: 'direct',
    baseUrl,
    model: 'openai/gpt-6-luna',
    apiKey: 'unused-key',
    timeoutMs: 1_000,
    maxTokens: 64,
    questions: false,
    recordTo,
  }) as const;

describe('api compiler with recorded answers (REQ-551)', () => {
  it('REQ-551: recorded mode replays the file and labels the answer; an unknown prompt fails', async () => {
    const file = join(mkdtempSync(join(tmpdir(), 'compiler-')), 'answers.jsonl');
    writeFileSync(file, recordingLine(request, answer, new Date('2026-12-08T00:00:00Z')));
    const provider = compilerProviderFor(recorded(file), LOG);
    const res = await provider.complete(request, signal);
    expect(res.text).toBe(answer.text);
    expect(recordedLabelOf(res)).toBe('Recorded on openai/gpt-6-luna, 2026-12-08');
    const other = { ...request, messages: [{ role: 'user' as const, content: 'Other' }] };
    await expect(provider.complete(other, signal)).rejects.toMatchObject({ status: 404 });
  });

  it('REQ-551: a broken, missing or unwritable file is a config error naming its variable', () => {
    const dir = mkdtempSync(join(tmpdir(), 'compiler-'));
    const bad = join(dir, 'bad.jsonl');
    writeFileSync(bad, 'not json\n{}\n');
    expect(() => compilerProviderFor(recorded(bad), LOG)).toThrow(ConfigError);
    expect(() => compilerProviderFor(recorded(bad), LOG)).toThrow(
      'NL_COMPILER_RECORDINGS_FILE: line 1 is not JSON',
    );
    expect(() => compilerProviderFor(recorded(join(dir, 'none.jsonl')), LOG)).toThrow(
      'NL_COMPILER_RECORDINGS_FILE: cannot be read',
    );
    expect(() =>
      compilerProviderFor(direct('https://api.openai.com/v1', join(dir, 'no', 'a.jsonl')), LOG),
    ).toThrow('NL_COMPILER_RECORD_TO: cannot be written');
  });

  it('REQ-551: a live compiler with NL_COMPILER_RECORD_TO appends each answer, owner-only, and a live answer has no label', async () => {
    const server = createServer((_req, res) => {
      res.setHeader('content-type', 'application/json');
      res.end(
        JSON.stringify({
          model: 'openai/gpt-6-luna',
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
      const file = join(mkdtempSync(join(tmpdir(), 'compiler-')), 'answers.jsonl');
      writeFileSync(file, '', { mode: 0o644 });
      const live = compilerProviderFor(direct(`http://127.0.0.1:${String(port)}/v1`, file), LOG);
      const res = await live.complete(request, signal);
      expect(recordedLabelOf(res)).toBeUndefined();
      expect(readFileSync(file, 'utf8').trim().split('\n')).toHaveLength(1);
      expect(vi.mocked(chmodSync)).toHaveBeenCalledWith(file, 0o600);
      // Node on Windows shows only the read-only flag: 0o666 means writable, as 0o600 leaves it.
      expect(statSync(file).mode & 0o777).toBe(process.platform === 'win32' ? 0o666 : 0o600);
      const replay = compilerProviderFor(recorded(file), LOG);
      expect((await replay.complete(request, signal)).text).toBe(answer.text);
    } finally {
      server.close();
    }
  });
});
