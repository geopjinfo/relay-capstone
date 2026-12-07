import type { ChatBody } from '../domain/upstream.js';

/**
 * The Messages API version this adapter speaks. From 2026-10-21 the API refuses `temperature`,
 * `top_p` and `top_k`, so the request mapping drops them rather than forwarding a 400.
 */
export const ANTHROPIC_VERSION = '2026-10-21';

// Messages requires max_tokens; Relay's AI nodes rarely set it, and a schema-bound answer is short.
const DEFAULT_MAX_TOKENS = 4_096;

type Json = Readonly<Record<string, unknown>>;

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

const count = (v: unknown): number | undefined =>
  typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 ? v : undefined;

/** Plain text of an OpenAI-style message content: a string, or text parts joined. */
function textOf(content: unknown): string | undefined {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return undefined;
  const parts: string[] = [];
  for (const part of content) {
    if (!isRecord(part) || part.type !== 'text' || typeof part.text !== 'string') return undefined;
    parts.push(part.text);
  }
  return parts.join('');
}

export type MappedRequest =
  { readonly ok: true; readonly body: Json } | { readonly ok: false; readonly reason: string };

/**
 * An OpenAI chat body as Prism receives it, as a Messages request. System and developer turns
 * become `system`; a `json_schema` response format becomes native structured output, because
 * the newest models refuse a forced tool call. Anything the adapter can't carry faithfully
 * (tool calls, images, a role it doesn't know) is refused here instead of being half-sent.
 */
export function toMessagesRequest(body: ChatBody, model: string): MappedRequest {
  const raw = body.messages;
  if (!Array.isArray(raw)) return { ok: false, reason: 'messages missing' };
  const system: string[] = [];
  const messages: { role: 'user' | 'assistant'; content: string }[] = [];
  for (const m of raw) {
    if (!isRecord(m)) return { ok: false, reason: 'message not an object' };
    const text = textOf(m.content);
    if (text === undefined) return { ok: false, reason: 'only text content is supported' };
    if (m.role === 'system' || m.role === 'developer') {
      system.push(text);
    } else if (m.role === 'user' || m.role === 'assistant') {
      const last = messages.at(-1);
      // Messages wants alternating turns; two in a row from one side read as one turn.
      if (last?.role === m.role) last.content = `${last.content}\n\n${text}`;
      else messages.push({ role: m.role, content: text });
    } else {
      return { ok: false, reason: 'unsupported message role' };
    }
  }
  if (messages[0]?.role !== 'user') return { ok: false, reason: 'first turn must be the user' };
  // The Messages API refuses an empty text turn; say so here rather than spend a call on it.
  if (messages.some((m) => m.content === '')) return { ok: false, reason: 'empty message' };
  if (body.tools !== undefined || body.tool_choice !== undefined) {
    return { ok: false, reason: 'tool calls are not supported' };
  }
  if (body.stream === true) return { ok: false, reason: 'streaming is not supported' };

  const maxTokens = count(body.max_completion_tokens) ?? count(body.max_tokens);
  const out: Record<string, unknown> = {
    model,
    max_tokens: maxTokens !== undefined && maxTokens > 0 ? maxTokens : DEFAULT_MAX_TOKENS,
    messages,
  };
  if (system.length > 0) out.system = system.join('\n\n');
  const stop = body.stop;
  if (typeof stop === 'string') out.stop_sequences = [stop];
  else if (Array.isArray(stop) && stop.every((s) => typeof s === 'string')) {
    out.stop_sequences = stop;
  }
  const format = body.response_format;
  if (isRecord(format) && format.type === 'json_schema') {
    const schema = isRecord(format.json_schema) ? format.json_schema.schema : undefined;
    if (!isRecord(schema)) return { ok: false, reason: 'json_schema without a schema' };
    out.output_config = { format: { type: 'json_schema', schema } };
  }
  return { ok: true, body: out };
}

const FINISH: Readonly<Record<string, string>> = {
  end_turn: 'stop',
  stop_sequence: 'stop',
  max_tokens: 'length',
  refusal: 'content_filter',
  model_context_window_exceeded: 'length',
};

/**
 * A Messages response as the OpenAI completion the rest of Prism reads, or undefined for a body
 * that isn't one. Only text blocks count: thinking blocks carry no answer.
 */
export function fromMessagesResponse(body: unknown): Json | undefined {
  if (!isRecord(body) || body.type !== 'message' || !Array.isArray(body.content)) return undefined;
  const text: string[] = [];
  for (const block of body.content) {
    if (!isRecord(block)) return undefined;
    if (block.type === 'text' && typeof block.text === 'string') text.push(block.text);
  }
  const stop = typeof body.stop_reason === 'string' ? body.stop_reason : undefined;
  // A tool call or a paused turn has no answer to give a node; let it read as a bad completion.
  if (stop === 'tool_use' || stop === 'pause_turn') return undefined;
  const usage = isRecord(body.usage) ? body.usage : {};
  const input = count(usage.input_tokens);
  const output = count(usage.output_tokens);
  // Cached prompt tokens count as full-price prompt tokens: conservative, and Prism sends no cache
  // markers today, so both counts are zero (D-1522).
  const cached =
    (count(usage.cache_read_input_tokens) ?? 0) + (count(usage.cache_creation_input_tokens) ?? 0);
  return {
    id: typeof body.id === 'string' ? body.id : undefined,
    object: 'chat.completion',
    model: typeof body.model === 'string' ? body.model : undefined,
    choices: [
      {
        index: 0,
        message: { role: 'assistant', content: text.join('') },
        finish_reason: (stop !== undefined && FINISH[stop]) || 'stop',
      },
    ],
    ...(input !== undefined && output !== undefined
      ? {
          usage: {
            prompt_tokens: input + cached,
            completion_tokens: output,
            total_tokens: input + cached + output,
          },
        }
      : {}),
  };
}
