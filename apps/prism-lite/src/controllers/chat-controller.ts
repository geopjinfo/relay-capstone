import { z } from 'zod';
import { errorBody, PrismError } from '../domain/errors.js';
import { plausibleProviderKey, PROVIDER_KEY_HEADER } from '../services/byok-targets.js';
import type { CallPhase, ChatReply, GatewayService } from '../services/gateway-service.js';

// OpenAI-compatible, and only fields whose cost the hold covers (D-237, D-1524). A field that could
// multiply the cost (`n`, tools, `max_completion_tokens`) or isn't listed is a 400, never
// forwarded: the hold counts message text, max_tokens and a json_schema format, nothing else.
const MAX_SCHEMA_BYTES = 16_384;
const MAX_SCHEMA_DEPTH = 32;
const UNSAFE_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

/** A plain JSON value no deeper than the limit, with no key a parser would treat specially. */
function plainJson(value: unknown, depth = 0): boolean {
  if (depth > MAX_SCHEMA_DEPTH) return false;
  if (value === null || ['string', 'number', 'boolean'].includes(typeof value)) return true;
  if (Array.isArray(value)) return value.every((v) => plainJson(v, depth + 1));
  if (typeof value !== 'object') return false;
  return Object.entries(value).every(([k, v]) => !UNSAFE_KEYS.has(k) && plainJson(v, depth + 1));
}

const ChatCompletionRequest = z
  .strictObject({
    model: z.string().min(1).max(100),
    messages: z
      .array(z.strictObject({ role: z.enum(['system', 'user', 'assistant']), content: z.string() }))
      .min(1),
    max_tokens: z.int().positive().optional(),
    stream: z.boolean().optional(),
    // Accepted for OpenAI clients that always send it; the gateway asks for usage regardless.
    stream_options: z.strictObject({ include_usage: z.boolean().optional() }).optional(),
    n: z.literal(1).optional(),
    temperature: z.number().min(0).max(2).optional(),
    top_p: z.number().min(0).max(1).optional(),
    stop: z.union([z.string(), z.array(z.string()).max(4)]).optional(),
    presence_penalty: z.number().min(-2).max(2).optional(),
    frequency_penalty: z.number().min(-2).max(2).optional(),
    seed: z.int().optional(),
    user: z.string().max(200).optional(),
    // Only json_schema, and only on a workspace model the operator marked as supporting it
    // (REQ-414); the hold counts the schema's bytes as prompt tokens.
    response_format: z
      .strictObject({
        type: z.literal('json_schema'),
        json_schema: z.strictObject({
          name: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/),
          // Checked on the raw value: a record schema would drop an own __proto__ key unseen.
          schema: z.custom<Record<string, unknown>>(
            (v) => typeof v === 'object' && v !== null && !Array.isArray(v) && plainJson(v),
          ),
          strict: z.boolean().optional(),
        }),
      })
      .refine((v) => Buffer.byteLength(JSON.stringify(v)) <= MAX_SCHEMA_BYTES, {
        error: `over ${String(MAX_SCHEMA_BYTES)} bytes`,
      })
      .optional(),
  })
  .refine((b) => b.stream_options === undefined || b.stream === true, {
    path: ['stream_options'],
    error: 'only with stream: true',
  });

export interface ChatInput {
  readonly body: unknown;
  readonly header: (name: string) => string | undefined;
  /** Aborts when the client disconnects (REQ-523). */
  readonly signal?: AbortSignal;
}

const bearer = (v: string | undefined): string | undefined =>
  v?.startsWith('Bearer ') === true && v.length > 7 ? v.slice(7) : undefined;

function positiveInt(v: string | undefined): number | undefined {
  if (v === undefined || !/^\d+$/.test(v)) return undefined;
  const n = Number(v);
  return Number.isSafeInteger(n) ? n : undefined;
}

// W3C traceparent: version-traceid-spanid-flags; the trace id is the second field.
const otelTraceId = (v: string | undefined): string | undefined =>
  /^[0-9a-f]{2}-([0-9a-f]{32})-[0-9a-f]{16}-[0-9a-f]{2}$/.exec(v ?? '')?.[1];

/** An id, not text: a malformed scope turns the cache off for the call rather than share it. */
const CACHE_SCOPE = /^[A-Za-z0-9_.:-]{1,128}$/;

function cacheScope(header: string | undefined): { cacheScope?: string | null } {
  if (header === undefined) return {};
  return { cacheScope: CACHE_SCOPE.test(header) ? header : null };
}

// Anything but the two phases Relay sends means no phase, so the call never takes part in replay.
function callPhase(header: string | undefined): { callPhase?: CallPhase } {
  const phase = header?.trim().toLowerCase();
  return phase === 'first' || phase === 'repair' ? { callPhase: phase } : {};
}

export function createChatController(gateway: GatewayService) {
  return {
    async completions(input: ChatInput): Promise<ChatReply> {
      const parsed = ChatCompletionRequest.safeParse(input.body);
      if (!parsed.success) {
        // Names the offending fields, never their values.
        const fields = [
          ...new Set(
            parsed.error.issues.flatMap((i) =>
              i.code === 'unrecognized_keys' ? i.keys : [i.path.join('.') || 'body'],
            ),
          ),
        ];
        const err = new PrismError(
          'invalid_request',
          `expected a chat completion request; check ${fields.join(', ')}`,
        );
        return {
          status: err.status,
          headers: {},
          body: errorBody(err),
        };
      }
      const pin = input.header('x-prism-route-version');
      const routeVersion =
        pin === undefined || !/^[1-9]\d{0,3}$/.test(pin.trim()) ? undefined : Number(pin.trim());
      // A pin that doesn't parse would silently serve the latest version instead (REQ-415).
      if (
        pin !== undefined &&
        (routeVersion === undefined || routeVersion < 1 || routeVersion > 1000)
      ) {
        const err = new PrismError(
          'invalid_request',
          'x-prism-route-version must be a whole number from 1 to 1000',
        );
        return { status: err.status, headers: {}, body: errorBody(err) };
      }
      const providerKey = input.header(PROVIDER_KEY_HEADER);
      // Named, never quoted: the value is someone's paid key.
      if (providerKey !== undefined && !plausibleProviderKey(providerKey)) {
        const err = new PrismError(
          'invalid_request',
          `${PROVIDER_KEY_HEADER} must be 8 to 512 printable characters with no spaces`,
        );
        return { status: err.status, headers: {}, body: errorBody(err) };
      }
      const { model, messages, max_tokens: maxTokens, stream, ...rest } = parsed.data;
      // The upstream client sets the stream fields itself (REQ-523).
      const forward = Object.fromEntries(
        Object.entries(rest).filter(([k]) => k !== 'stream_options'),
      );
      return gateway.chat({
        apiKey: bearer(input.header('authorization')),
        model,
        messages,
        maxTokens,
        body: { ...forward, messages },
        deadlineMs: positiveInt(input.header('x-prism-timeout-ms')),
        idempotencyKey: input.header('idempotency-key')?.slice(0, 200),
        ...callPhase(input.header('x-relay-call-phase')),
        traceId: input.header('x-relay-trace-id')?.slice(0, 64),
        otelTraceId: otelTraceId(input.header('traceparent')),
        cacheAllowed: input.header('x-prism-cache')?.trim().toLowerCase() === 'allow',
        ...cacheScope(input.header('x-prism-cache-scope')),
        stream: stream === true,
        ...(routeVersion === undefined ? {} : { routeVersion }),
        ...(input.signal === undefined ? {} : { signal: input.signal }),
        ...(providerKey === undefined ? {} : { providerKey }),
      });
    },
  };
}

export type ChatController = ReturnType<typeof createChatController>;
