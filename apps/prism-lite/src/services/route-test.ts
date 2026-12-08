import { z } from 'zod';
import type { VirtualKey } from '../domain/keys.js';
import {
  ROUTE_TEST_ANSWER_CHARS,
  type RouteTestResult,
} from '../provider-connection-dependencies.js';
import type { ChatReply, ChatRequest } from './gateway-service.js';

/** A short fixed prompt: the test proves the route answers, not what it answers. */
export const TEST_PROMPT = 'Reply with the single word: ready';
export const TEST_MAX_TOKENS = 16;
/** Cuts every attempt to what's left, so a route of slow steps can't hold the admin's request. */
export const TEST_DEADLINE_MS = 30_000;

export type RouteTestOutcome = RouteTestResult | { readonly kind: 'run_key_missing' };

const Answer = z.object({
  model: z.string().optional(),
  choices: z.array(z.object({ message: z.object({ content: z.string().nullable() }) })).min(1),
});
const Failure = z.object({ error: z.object({ code: z.string(), message: z.string() }) });

export const runKeyId = (workspaceId: string) => `run:${workspaceId}`;

/**
 * One test prompt through a workspace route (REQ-426), sent as the workspace's run key on the
 * normal chat path, so it is limited, metered, logged and traced as a run's call would be.
 */
export function createRouteTester(deps: {
  readonly keys: { findById(id: string): Promise<VirtualKey | undefined> };
  readonly gateway: { chat(req: ChatRequest, as?: VirtualKey): Promise<ChatReply> };
  readonly now: () => number;
}) {
  return {
    async test(workspaceId: string, alias: string): Promise<RouteTestOutcome> {
      const key = await deps.keys.findById(runKeyId(workspaceId));
      // A key bound to another workspace can't own this id, but a test must never cross one.
      if (key?.enabled !== true || key.workspaceId !== workspaceId) {
        return { kind: 'run_key_missing' };
      }
      const messages = [{ role: 'user', content: TEST_PROMPT }];
      const started = deps.now();
      const reply = await deps.gateway.chat(
        {
          apiKey: undefined,
          model: alias,
          messages,
          maxTokens: TEST_MAX_TOKENS,
          // The upstream body is built from this, as the chat controller builds it (D-237).
          body: { temperature: 0, messages },
          deadlineMs: TEST_DEADLINE_MS,
          idempotencyKey: undefined,
          traceId: undefined,
          otelTraceId: undefined,
        },
        key,
      );
      const latencyMs = Math.max(0, Math.round(deps.now() - started));
      if (reply.status === 200) {
        const body = Answer.safeParse(reply.body);
        return {
          alias,
          ok: true,
          status: reply.status,
          latencyMs,
          connectionId: reply.headers['x-prism-provider'] ?? null,
          model: body.success ? (body.data.model ?? null) : null,
          fallback: reply.headers['x-prism-fallback'] === 'true',
          answer: body.success
            ? (body.data.choices[0]?.message.content ?? '').slice(0, ROUTE_TEST_ANSWER_CHARS)
            : '',
        };
      }
      const failure = Failure.safeParse(reply.body);
      return {
        alias,
        ok: false,
        status: reply.status,
        latencyMs,
        error: failure.success
          ? failure.data.error
          : { code: 'internal', message: 'the gateway gave no reason' },
      };
    },
  };
}

export type RouteTester = ReturnType<typeof createRouteTester>;
