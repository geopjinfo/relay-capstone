import { UpstreamError, type AiProvider, type AiRequest } from '@relay/engine';
import { describe, expect, it } from 'vitest';
import {
  parseRecordings,
  RECORDED_META,
  RecordedAiProvider,
  recordingAiProvider,
  recordingKey,
  recordingLine,
  RecordingsError,
} from '../../src/ai/recorded-provider.js';

// Recorded answers for the public demo (REQ-551): a real model's answers replay by prompt hash,
// labelled with the model and date they were recorded on.

const signal = new AbortController().signal;
const request: AiRequest = {
  model: 'openai/gpt-6-luna',
  messages: [
    { role: 'system', content: 'Reply with one JSON value.' },
    { role: 'user', content: 'Triage: parcel stuck in transit' },
  ],
  temperature: 0,
  maxTokens: 1024,
  deadlineMs: 15_000,
};
const answer = {
  text: '{"category":"shipping"}',
  usage: { prompt: 40, completion: 6 },
  model: 'openai/gpt-6-luna',
  finishReason: 'stop',
};
const live: AiProvider = { complete: () => Promise.resolve(answer) };
const on = new Date('2026-12-08T09:30:00Z');

describe('recorded AI answers (REQ-551)', () => {
  it('REQ-551: replays a recorded answer by prompt hash, labelled with its model and date', async () => {
    const recordings = parseRecordings(recordingLine(request, answer, on));
    const replay = await new RecordedAiProvider(recordings).complete(request, signal);
    expect(replay).toEqual({
      ...answer,
      meta: { [RECORDED_META]: 'Recorded on openai/gpt-6-luna, 2026-12-08' },
    });
  });

  it('REQ-551: the key is the exact messages, so any change in the prompt misses', async () => {
    const provider = new RecordedAiProvider(parseRecordings(recordingLine(request, answer, on)));
    const edited: AiRequest = {
      ...request,
      messages: [
        { role: 'system', content: 'Reply with one JSON value.' },
        { role: 'user', content: 'Triage: late' },
      ],
    };
    expect(recordingKey(edited.messages)).not.toBe(recordingKey(request.messages));
    const miss = await provider.complete(edited, signal).catch((e: unknown) => e);
    expect(miss).toBeInstanceOf(UpstreamError);
    expect(miss).toMatchObject({ code: 'upstream_http', class: 'permanent', status: 404 });
    // The model and the other request fields don't take part: only what the model is shown does.
    expect(
      await provider.complete({ ...request, model: 'other', maxTokens: 9 }, signal),
    ).toMatchObject({ text: answer.text });
  });

  it('REQ-551: a recording session appends one line per answered call and nothing on a failure', async () => {
    const lines: string[] = [];
    const errors: unknown[] = [];
    const push = (l: string) => {
      lines.push(l);
      return Promise.resolve();
    };
    const recorder = recordingAiProvider(
      live,
      push,
      (e) => errors.push(e),
      () => on,
    );
    expect(await recorder.complete(request, signal)).toEqual(answer);
    const failing = recordingAiProvider(
      { complete: () => Promise.reject(new Error('down')) },
      push,
      (e) => errors.push(e),
    );
    await expect(failing.complete(request, signal)).rejects.toThrow('down');
    expect(lines).toEqual([recordingLine(request, answer, on)]);
    expect(errors).toEqual([]);
  });

  it('REQ-551: a failed append keeps the paid answer and reports the failure', async () => {
    const errors: unknown[] = [];
    const full = new Error('disk full');
    const stuck = recordingAiProvider(
      live,
      () => Promise.reject(full),
      (e) => errors.push(e),
    );
    expect(await stuck.complete(request, signal)).toEqual(answer);
    expect(errors).toEqual([full]);
  });

  it('REQ-551: a prompt recorded twice keeps its last answer, and a cut-off last line is dropped', () => {
    const line = recordingLine(request, answer, on);
    const again = recordingLine(request, { ...answer, text: '{"category":"refund"}' }, on);
    expect(parseRecordings(`${line}${again}`).get(recordingKey(request.messages))?.text).toBe(
      '{"category":"refund"}',
    );
    // A crash mid-append leaves a last line with no newline after it.
    expect(parseRecordings(`${line}${again.slice(0, 30)}`).size).toBe(1);
    expect(parseRecordings(`\n${line}\n`).size).toBe(1);
  });

  it('REQ-551: a recordings file with a bad line before its end is refused', () => {
    const line = recordingLine(request, answer, on);
    expect(() => parseRecordings(`not json\n${line}`)).toThrow('line 1 is not JSON');
    expect(() => parseRecordings(line.replace('"stop"', '""'))).toThrow(RecordingsError);
  });
});
