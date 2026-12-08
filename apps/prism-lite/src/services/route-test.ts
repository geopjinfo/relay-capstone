import { z } from 'zod';
import { ANY_ROUTE, type VirtualKey } from '../domain/keys.js';
import { estimatePromptTokens } from '../domain/prices.js';
import {
  ROUTE_COMPLETE_MAX_CHARS,
  ROUTE_TEST_ANSWER_CHARS,
  type RouteCompleteRequest,
  type RouteCompleteResult,
  type RouteTestResult,
} from '../provider-connection-dependencies.js';
import type { ChatReply, ChatRequest } from './gateway-service.js';

/** A short fixed prompt: the test proves the route answers, not what it answers. */
export const TEST_PROMPT = 'Reply with the single word: ready';
export const TEST_MAX_TOKENS = 16;
/** Cuts every attempt to what's left, so a route of slow steps can't hold the admin's request. */
export const TEST_DEADLINE_MS = 30_000;

export type RouteTestOutcome =
  RouteTestResult | { readonly kind: 'run_key_missing' } | { readonly kind: 'not_found' };
export type RouteCompleteOutcome =
  RouteCompleteResult | { readonly kind: 'run_key_missing' } | { readonly kind: 'not_found' };

const Answer = z.object({
  model: z.string().optional(),
  choices: z
    .array(
      z.object({
        message: z.object({ content: z.string().nullable() }),
        finish_reason: z.string().nullable().optional(),
      }),
    )
    .min(1),
  usage: z.object({ prompt_tokens: z.int().min(0), completion_tokens: z.int().min(0) }).optional(),
});
const Failure = z.object({ error: z.object({ code: z.string(), message: z.string() }) });

export const runKeyId = (workspaceId: string) => `run:${workspaceId}`;

/** The wire caps a text field at 200; cut by code point so no half of a pair is left. */
const cut = (text: string) => Array.from(text).slice(0, ROUTE_TEST_ANSWER_CHARS).join('');

/** As 0019 makes one: Relay's, enabled, of this workspace, and allowed every route only. */
function isRunKey(key: VirtualKey | undefined, workspaceId: string): key is VirtualKey {
  return (
    key?.enabled === true &&
    key.workspaceId === workspaceId &&
    key.policy.origin === 'relay' &&
    key.allowedModels.length === 1 &&
    key.allowedModels[0] === ANY_ROUTE
  );
}

/**
 * One test prompt through a workspace route (REQ-426), sent as the workspace's run key on the
 * normal chat path, so it is limited, metered, logged and traced as a run's call would be.
 */
export function createRouteTester(deps: {
  readonly keys: { findById(id: string): Promise<VirtualKey | undefined> };
  /** The live version of a route, so a missing or retired name answers 404 before any call. */
  readonly routes: {
    find(workspaceId: string, alias: string): Promise<{ readonly retired: boolean } | undefined>;
  };
  readonly gateway: { chat(req: ChatRequest, as?: VirtualKey): Promise<ChatReply> };
  readonly now: () => number;
}) {
  /** The run key, the live route and one call through it; the reply as the gateway gave it. */
  async function send(
    workspaceId: string,
    alias: string,
    messages: readonly { readonly role: string; readonly content: string }[],
    maxTokens: number,
    temperature: number,
  ) {
    const key = await deps.keys.findById(runKeyId(workspaceId));
    // Anything else under that id (an operator's key, a disabled one) is not the key runs use.
    if (!isRunKey(key, workspaceId)) return { kind: 'run_key_missing' } as const;
    const route = await deps.routes.find(workspaceId, alias);
    if (route === undefined || route.retired) return { kind: 'not_found' } as const;
    const started = deps.now();
    const reply = await deps.gateway.chat(
      {
        apiKey: undefined,
        model: alias,
        messages,
        maxTokens,
        // The upstream body is built from this, as the chat controller builds it (D-237).
        body: { temperature, messages },
        deadlineMs: TEST_DEADLINE_MS,
        idempotencyKey: undefined,
        traceId: undefined,
        otelTraceId: undefined,
      },
      key,
    );
    const latencyMs = Math.max(0, Math.round(deps.now() - started));
    const answer = reply.status === 200 ? Answer.safeParse(reply.body) : undefined;
    return { kind: 'sent', reply, latencyMs, answer } as const;
  }

  function failed(
    alias: string,
    sent: { readonly reply: ChatReply; readonly latencyMs: number; readonly answer: unknown },
  ) {
    if (sent.answer !== undefined) {
      return {
        alias,
        ok: false,
        status: 502,
        latencyMs: sent.latencyMs,
        error: { code: 'internal', message: 'the route answered in a shape Relay cannot read' },
      } as const;
    }
    const failure = Failure.safeParse(sent.reply.body);
    return {
      alias,
      ok: false,
      status: sent.reply.status,
      latencyMs: sent.latencyMs,
      error: failure.success
        ? failure.data.error
        : { code: 'internal', message: 'the gateway gave no reason' },
    } as const;
  }

  return {
    async test(workspaceId: string, alias: string): Promise<RouteTestOutcome> {
      const messages = [{ role: 'user', content: TEST_PROMPT }];
      const sent = await send(workspaceId, alias, messages, TEST_MAX_TOKENS, 0);
      if (sent.kind !== 'sent') return sent;
      if (sent.answer?.success === true) {
        const provider = sent.reply.headers['x-prism-provider'];
        return {
          alias,
          ok: true,
          status: sent.reply.status,
          latencyMs: sent.latencyMs,
          connectionId: provider === undefined ? null : cut(provider),
          model: sent.answer.data.model === undefined ? null : cut(sent.answer.data.model),
          fallback: sent.reply.headers['x-prism-fallback'] === 'true',
          answer: cut(sent.answer.data.choices[0]?.message.content ?? ''),
        };
      }
      return failed(alias, sent);
    },

    /**
     * One simulator model call through a route (REQ-338): the caller's messages, the same key,
     * limits, metering and log as a run's call. The whole answer comes back, up to the cap.
     */
    async complete(
      workspaceId: string,
      alias: string,
      req: RouteCompleteRequest,
    ): Promise<RouteCompleteOutcome> {
      const sent = await send(workspaceId, alias, req.messages, req.maxTokens, req.temperature);
      if (sent.kind !== 'sent') return sent;
      const data = sent.answer?.success === true ? sent.answer.data : undefined;
      const text = data?.choices[0]?.message.content ?? '';
      if (data !== undefined && text.length <= ROUTE_COMPLETE_MAX_CHARS) {
        const provider = sent.reply.headers['x-prism-provider'];
        return {
          alias,
          ok: true,
          status: sent.reply.status,
          latencyMs: sent.latencyMs,
          connectionId: provider === undefined ? null : cut(provider),
          model: data.model === undefined ? null : cut(data.model),
          fallback: sent.reply.headers['x-prism-fallback'] === 'true',
          text,
          finishReason: data.choices[0]?.finish_reason ?? null,
          // A provider that sends no usage is estimated, as the chat path bills it, so the
          // simulator's max_ai_tokens check doesn't read it as free.
          usage: {
            prompt: data.usage?.prompt_tokens ?? estimatePromptTokens(req.messages),
            completion: data.usage?.completion_tokens ?? estimatePromptTokens([{ content: text }]),
          },
        };
      }
      // An answer longer than the cap is refused rather than cut: a cut JSON answer would read as
      // the model's own malformed reply and send the simulator into a repair it didn't earn.
      // UTF-16 units, as the api's schema counts them. Its own code, so no caller retries it.
      if (data !== undefined) {
        return {
          alias,
          ok: false,
          status: 502,
          latencyMs: sent.latencyMs,
          error: {
            code: 'answer_too_large',
            message: `the answer is over ${String(ROUTE_COMPLETE_MAX_CHARS)} characters`,
          },
        };
      }
      return failed(alias, sent);
    },
  };
}

export type RouteTester = ReturnType<typeof createRouteTester>;
