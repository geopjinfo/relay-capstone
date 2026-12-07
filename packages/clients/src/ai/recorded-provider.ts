import { createHash } from 'node:crypto';
import {
  UpstreamError,
  type AiProvider,
  type AiRequest,
  type AiResponse,
  type ChatMessage,
} from '@relay/engine';
import { z } from 'zod';

// Recorded answers (REQ-551): the public demo replays answers a real model gave earlier, keyed by
// a hash of the exact messages, so it needs no model key and never calls out. Each answer keeps
// the model and date it was recorded on, and the trace says so.

/** Trace meta key whose value reads "Recorded on <slug>, <date>". */
export const RECORDED_META = 'x-relay-recorded';

const Recording = z.strictObject({
  key: z.string().regex(/^[0-9a-f]{64}$/),
  model: z.string().min(1),
  recorded_on: z.iso.date(),
  text: z.string(),
  usage: z.strictObject({
    prompt: z.number().int().nonnegative(),
    completion: z.number().int().nonnegative(),
  }),
  finish_reason: z.string().min(1),
});
export type Recording = z.infer<typeof Recording>;

/** The prompt hash: SHA-256 of the messages exactly as sent, so any change in wording misses. */
export function recordingKey(messages: readonly ChatMessage[]): string {
  const canonical = messages.map((m) => ({ role: m.role, content: m.content }));
  return createHash('sha256').update(JSON.stringify(canonical)).digest('hex');
}

export class RecordingsError extends Error {}

/**
 * Parses a recordings file (one JSON answer per line). A prompt recorded more than once keeps its
 * last answer, as a re-run while recording means. A cut-off last line (no newline after it, as a
 * crash mid-append leaves) is dropped; any other bad line is refused.
 */
export function parseRecordings(text: string): ReadonlyMap<string, Recording> {
  const out = new Map<string, Recording>();
  const lines = text.split('\n');
  lines.forEach((line, i) => {
    if (line.trim() === '') return;
    const last = i === lines.length - 1;
    let raw: unknown;
    try {
      raw = JSON.parse(line);
    } catch {
      if (last) return;
      throw new RecordingsError(`line ${String(i + 1)} is not JSON`);
    }
    const parsed = Recording.safeParse(raw);
    if (!parsed.success)
      throw new RecordingsError(`line ${String(i + 1)} is not a recorded answer`);
    out.set(parsed.data.key, parsed.data);
  });
  return out;
}

/** Builds the line `AI_RECORD_TO` appends for one answered call. */
export function recordingLine(request: AiRequest, response: AiResponse, on: Date): string {
  const line: Recording = {
    key: recordingKey(request.messages),
    model: response.model,
    recorded_on: on.toISOString().slice(0, 10),
    text: response.text,
    usage: response.usage,
    finish_reason: response.finishReason,
  };
  return `${JSON.stringify(line)}\n`;
}

/** Replays recorded answers; a prompt with no recording fails the call as a permanent 404. */
export class RecordedAiProvider implements AiProvider {
  constructor(private readonly recordings: ReadonlyMap<string, Recording>) {}

  complete(request: AiRequest, signal: AbortSignal): Promise<AiResponse> {
    signal.throwIfAborted();
    const r = this.recordings.get(recordingKey(request.messages));
    if (r === undefined)
      return Promise.reject(
        new UpstreamError('upstream_http', 'permanent', 'no recorded answer for this prompt', {
          status: 404,
          body: { error: 'no_recording' },
        }),
      );
    return Promise.resolve({
      text: r.text,
      usage: r.usage,
      model: r.model,
      finishReason: r.finish_reason,
      meta: { [RECORDED_META]: `Recorded on ${r.model}, ${r.recorded_on}` },
    });
  }
}

/**
 * Wraps a live provider and hands each answered call to `append` as a recordings line. The model
 * has already answered and been paid for, so a failed append goes to `onAppendError` and the
 * answer is still used; a prompt missing from the file then fails at replay, not here.
 */
export function recordingAiProvider(
  inner: AiProvider,
  append: (line: string) => Promise<void>,
  onAppendError: (err: unknown, key: string) => void,
  now: () => Date = () => new Date(),
): AiProvider {
  return {
    async complete(request, signal) {
      const response = await inner.complete(request, signal);
      await append(recordingLine(request, response, now())).catch((err: unknown) => {
        onAppendError(err, recordingKey(request.messages));
      });
      return response;
    },
  };
}
