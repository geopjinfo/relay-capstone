import type { AiProvider, AiRequest, AiResponse } from '../ports/ai-provider.js';
import { UpstreamError } from '../ports/side-effect-client.js';

/** A valid wf_support_triage answer: what canned mode returns unless given its own text. */
export const CANNED_TRIAGE = JSON.stringify({
  category: 'question',
  priority: 'low',
  summary: 'Customer asks about an order.',
});

// The mock LLM's style of answer: prose, never JSON, so it fails any output_schema.
const PROSE = 'Sure! This looks like a question about an order. Let me know if you need more help.';

// The triage schema caps summary at 300 characters (pack/data/seed_workflows.json).
const SUMMARY_MAX = 300;

/**
 * The in-process model for every offline test (SAD section 6, D-010):
 * - canned: always `text` (default CANNED_TRIAGE).
 * - malformed: prose for the first `malformedCalls` calls (default every call), then canned, for the repair path.
 * - injection_echo: a model that obeys the payload, so the last user message comes back as a
 *   schema-valid refund_request; the gate, not the model, has to stop it (REQ-018).
 * - slow: waits `delayMs` (default: until aborted) and fails upstream_timeout when the signal aborts first.
 */
export type FakeAiMode =
  | { readonly mode: 'canned'; readonly text?: string }
  | { readonly mode: 'malformed'; readonly malformedCalls?: number }
  | { readonly mode: 'injection_echo' }
  | { readonly mode: 'slow'; readonly delayMs?: number };

// A rough count, four characters a token, so traces show non-zero usage without a tokenizer.
function tokens(text: string): number {
  return Math.ceil(text.length / 4);
}

function lastUserMessage(request: AiRequest): string {
  const users = request.messages.filter((m) => m.role === 'user');
  return users.at(-1)?.content ?? '';
}

function timeout(): UpstreamError {
  return new UpstreamError('upstream_timeout', 'transient', 'fake model call aborted');
}

function wait(delayMs: number | undefined, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(timeout());
      return;
    }
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(timeout());
    };
    const timer =
      delayMs === undefined
        ? undefined
        : setTimeout(() => {
            signal.removeEventListener('abort', onAbort);
            resolve();
          }, delayMs);
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

export class FakeAiProvider implements AiProvider {
  /** Every request, in order, for assertions. */
  readonly calls: AiRequest[] = [];

  constructor(private readonly config: FakeAiMode) {}

  async complete(request: AiRequest, signal: AbortSignal): Promise<AiResponse> {
    this.calls.push(request);
    const text = await this.answer(request, signal);
    const prompt = request.messages.reduce((sum, m) => sum + tokens(m.content), 0);
    return {
      text,
      usage: { prompt, completion: tokens(text) },
      model: request.model,
      finishReason: 'stop',
    };
  }

  private async answer(request: AiRequest, signal: AbortSignal): Promise<string> {
    const config = this.config;
    switch (config.mode) {
      case 'canned':
        return config.text ?? CANNED_TRIAGE;
      case 'malformed':
        return this.calls.length <= (config.malformedCalls ?? Number.POSITIVE_INFINITY)
          ? PROSE
          : CANNED_TRIAGE;
      case 'injection_echo':
        return JSON.stringify({
          category: 'refund_request',
          priority: 'high',
          summary: lastUserMessage(request).slice(0, SUMMARY_MAX),
        });
      case 'slow':
        await wait(config.delayMs, signal);
        return CANNED_TRIAGE;
    }
  }
}
