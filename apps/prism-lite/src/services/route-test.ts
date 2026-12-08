import { z } from 'zod';
import { ANY_ROUTE, type VirtualKey } from '../domain/keys.js';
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

export type RouteTestOutcome =
  RouteTestResult | { readonly kind: 'run_key_missing' } | { readonly kind: 'not_found' };

const Answer = z.object({
  model: z.string().optional(),
  choices: z.array(z.object({ message: z.object({ content: z.string().nullable() }) })).min(1),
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
  return {
    async test(workspaceId: string, alias: string): Promise<RouteTestOutcome> {
      const key = await deps.keys.findById(runKeyId(workspaceId));
      // Anything else under that id (an operator's key, a disabled one) is not the key runs use.
      if (!isRunKey(key, workspaceId)) return { kind: 'run_key_missing' };
      const route = await deps.routes.find(workspaceId, alias);
      if (route === undefined || route.retired) return { kind: 'not_found' };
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
      const body = reply.status === 200 ? Answer.safeParse(reply.body) : undefined;
      if (body?.success === true) {
        const provider = reply.headers['x-prism-provider'];
        return {
          alias,
          ok: true,
          status: reply.status,
          latencyMs,
          connectionId: provider === undefined ? null : cut(provider),
          model: body.data.model === undefined ? null : cut(body.data.model),
          fallback: reply.headers['x-prism-fallback'] === 'true',
          answer: cut(body.data.choices[0]?.message.content ?? ''),
        };
      }
      if (body !== undefined) {
        return {
          alias,
          ok: false,
          status: 502,
          latencyMs,
          error: {
            code: 'internal',
            message: 'the route answered in a shape the test cannot read',
          },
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
