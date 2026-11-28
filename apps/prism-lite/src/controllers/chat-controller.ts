import { z } from 'zod';
import { PrismError } from '../domain/errors.js';
import type { ChatReply, GatewayService } from '../services/gateway-service.js';

// OpenAI-compatible, non-streaming. Fields the gateway doesn't read are forwarded untouched.
const ChatCompletionRequest = z.looseObject({
  model: z.string().min(1).max(100),
  messages: z.array(z.looseObject({ role: z.string().min(1), content: z.string() })).min(1),
  max_tokens: z.int().positive().optional(),
  stream: z.literal(false).optional(),
});

export interface ChatInput {
  readonly body: unknown;
  readonly header: (name: string) => string | undefined;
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

export function createChatController(gateway: GatewayService) {
  return {
    async completions(input: ChatInput): Promise<ChatReply> {
      const parsed = ChatCompletionRequest.safeParse(input.body);
      if (!parsed.success) {
        const err = new PrismError(
          'invalid_request',
          'expected a non-streaming chat completion with model and messages',
        );
        return {
          status: err.status,
          headers: {},
          body: { error: { code: err.code, message: err.message } },
        };
      }
      const { model, messages, max_tokens: maxTokens, ...rest } = parsed.data;
      return gateway.chat({
        apiKey: bearer(input.header('authorization')),
        model,
        messages,
        maxTokens,
        body: { ...rest, messages },
        deadlineMs: positiveInt(input.header('x-prism-timeout-ms')),
        idempotencyKey: input.header('idempotency-key')?.slice(0, 200),
        traceId: input.header('x-relay-trace-id')?.slice(0, 64),
        otelTraceId: otelTraceId(input.header('traceparent')),
      });
    },
  };
}

export type ChatController = ReturnType<typeof createChatController>;
