import {
  classifyHttpStatus,
  UpstreamError,
  type AiProvider,
  type AiRequest,
  type AiResponse,
} from '@relay/engine';
import type { Dispatcher } from 'undici';
import { z } from 'zod';
import { exchange } from '../http/exchange.js';

/** Deadline header Prism-lite reads to bound its own attempts; others ignore it (REQ-064, D-086). */
export const DEADLINE_HEADER = 'x-prism-timeout-ms';
// Left for the response to travel back, so a gateway never spends the whole budget upstream.
const DEADLINE_MARGIN_MS = 250;

export interface OpenAiCompatibleConfig {
  /** AI_BASE_URL, up to and including `/v1`. */
  readonly baseUrl: string;
  /** AI_API_KEY; sent only as the bearer token, never logged or put in an error. */
  readonly apiKey: string;
  /** UPSTREAM_MAX_RESPONSE_BYTES. */
  readonly maxResponseBytes: number;
  readonly dispatcher?: Dispatcher;
  /**
   * RELAY_AI_STRUCTURED_OUTPUT (REQ-428): send a request's output schema as `response_format`.
   * Off, the body is exactly v1's, which the graded profile depends on.
   */
  readonly structuredOutput?: boolean;
}

type JsonSchema = Readonly<Record<string, unknown>>;

const isList = (v: unknown): v is readonly unknown[] => Array.isArray(v);

const isSchema = (v: unknown): v is JsonSchema =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

/**
 * Whether OpenAI's strict mode would take the schema as it is: every object closes
 * `additionalProperties` and requires all of its properties. Anything else goes out with
 * strict false rather than rewritten, so the model sees the same schema Ajv checks.
 */
export function strictCompatible(schema: JsonSchema): boolean {
  if (schema['type'] === 'object' || 'properties' in schema) {
    const props = isSchema(schema['properties']) ? schema['properties'] : {};
    const required = Array.isArray(schema['required']) ? schema['required'] : [];
    if (schema['additionalProperties'] !== false) return false;
    if (!Object.keys(props).every((k) => required.includes(k))) return false;
  }
  const children: unknown[] = [];
  for (const key of ['properties', '$defs', 'definitions']) {
    const group = schema[key];
    if (isSchema(group)) children.push(...Object.values(group));
  }
  if (isSchema(schema['items'])) children.push(schema['items']);
  for (const key of ['anyOf', 'prefixItems']) {
    const list = schema[key];
    if (isList(list)) children.push(...list);
  }
  return children.every((c) => !isSchema(c) || strictCompatible(c));
}

function responseFormat(schema: JsonSchema): Record<string, unknown> {
  return {
    type: 'json_schema',
    json_schema: { name: 'relay_output', schema, strict: strictCompatible(schema) },
  };
}

// Only the fields Relay reads; anything else a provider adds is ignored.
const completionSchema = z.object({
  model: z.string().min(1),
  choices: z
    .array(
      z.object({
        message: z.object({ content: z.string().nullable() }),
        finish_reason: z.string().nullable(),
      }),
    )
    .min(1),
  usage: z.object({
    prompt_tokens: z.number().int().nonnegative(),
    completion_tokens: z.number().int().nonnegative(),
  }),
});

const errorBodySchema = z.object({ error: z.object({ message: z.string() }) });

function providerMessage(body: unknown): string {
  const parsed = errorBodySchema.safeParse(body);
  return parsed.success ? `: ${parsed.data.error.message.slice(0, 200)}` : '';
}

function gatewayMeta(headers: Readonly<Record<string, string>>): Record<string, string> {
  return Object.fromEntries(Object.entries(headers).filter(([k]) => k.startsWith('x-prism-')));
}

/**
 * The AiProvider for `mock`, `direct` and `prism` (D-010): one POST to `/chat/completions`.
 * Errors take the REQ-054 class, so 401 and 404 are permanent and 429 and 5xx transient (REQ-064).
 * The provider owns the call's timer, from the request's deadline, and sends what's left of it.
 */
export class OpenAiCompatibleProvider implements AiProvider {
  private readonly url: string;

  constructor(private readonly config: OpenAiCompatibleConfig) {
    this.url = `${config.baseUrl.replace(/\/+$/, '')}/chat/completions`;
  }

  async complete(req: AiRequest, signal: AbortSignal): Promise<AiResponse> {
    const res = await exchange(
      {
        method: 'POST',
        url: this.url,
        headers: {
          authorization: `Bearer ${this.config.apiKey}`,
          // The timer starts with this call, so all of the deadline is still left as it goes out.
          [DEADLINE_HEADER]: String(Math.max(0, req.deadlineMs - DEADLINE_MARGIN_MS)),
        },
        json: {
          model: req.model,
          messages: req.messages,
          temperature: req.temperature,
          max_tokens: req.maxTokens,
          ...(this.config.structuredOutput === true && req.outputSchema !== undefined
            ? { response_format: responseFormat(req.outputSchema) }
            : {}),
        },
      },
      {
        timeoutMs: req.deadlineMs,
        maxResponseBytes: this.config.maxResponseBytes,
        signal,
        dispatcher: this.config.dispatcher,
      },
    );
    if (res.status < 200 || res.status > 299) {
      throw new UpstreamError(
        'upstream_http',
        classifyHttpStatus(res.status),
        `model provider answered ${String(res.status)}${providerMessage(res.body)}`,
        { status: res.status, body: res.body },
      );
    }
    if (res.tooLarge) {
      throw new UpstreamError(
        'response_too_large',
        'permanent',
        `model reply is over ${String(this.config.maxResponseBytes)} bytes`,
        { status: res.status },
      );
    }
    const parsed = completionSchema.safeParse(res.body);
    const choice = parsed.success ? parsed.data.choices[0] : undefined;
    if (!parsed.success || choice === undefined) {
      throw new UpstreamError(
        'upstream_invalid_response',
        'permanent',
        'model provider sent a completion without model, choices or usage',
        { status: res.status },
      );
    }
    const meta = gatewayMeta(res.headers);
    return {
      text: choice.message.content ?? '',
      usage: {
        prompt: parsed.data.usage.prompt_tokens,
        completion: parsed.data.usage.completion_tokens,
      },
      model: parsed.data.model,
      // A null finish_reason still lands in the trace, as text a reader can see.
      finishReason: choice.finish_reason ?? 'unknown',
      ...(Object.keys(meta).length > 0 ? { meta } : {}),
    };
  }
}
