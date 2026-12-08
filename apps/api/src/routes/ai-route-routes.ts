import { ErrorBody, RouteChangeEvidence, RouteChangeOverride } from '@relay/contract';
import type { FastifyReply, FastifyRequest } from 'fastify';
import type { RouteRegistrar } from '../app.js';
import type { AiRouteController } from '../controllers/ai-route-controller.js';
import { toErrorResult } from '../controllers/http-result.js';
import {
  RouteChange,
  RouteHistory,
  RouteInput,
  RouteList,
  RouteParams,
  RouteRetire,
  RouteTestResult,
} from '../lib/gateway-schemas.js';
import { auditSourceFor } from './audit-source.js';
import { actorOf } from './auth-prehandler.js';
import { sendResult } from './send-result.js';

const errors = { 400: ErrorBody, 401: ErrorBody, 403: ErrorBody, 500: ErrorBody, 503: ErrorBody };
const lookupErrors = { ...errors, 404: ErrorBody };
const changeErrors = { ...lookupErrors, 409: ErrorBody };

/** A save, with what a gated route's change carries (REQ-501 part two); the gateway gets neither. */
const RouteSave = RouteInput.extend({
  evidence: RouteChangeEvidence.optional(),
  override: RouteChangeOverride.optional(),
});

/** The session's workspace, or the 403 already sent: routes belong to signed-in members. */
function sessionWorkspace(req: FastifyRequest, reply: FastifyReply): string | undefined {
  void reply.header('cache-control', 'no-store');
  const actor = actorOf(req);
  if (actor?.kind === 'session') return actor.workspaceId;
  void sendResult(reply, toErrorResult({ code: 'forbidden', message: 'A session is required' }));
  return undefined;
}

/** A workspace's named routes over its provider connections (REQ-415), proxied to the gateway. */
export function aiRouteRoutes(
  controller: AiRouteController,
  /** With eval suites on, saves may carry a gate's evidence or override (REQ-501 part two). */
  options: { readonly gated: boolean } = { gated: false },
): RouteRegistrar {
  return (app) => {
    app.get(
      '/ai/routes',
      {
        schema: {
          tags: ['ai'],
          description:
            "The latest version of each of the workspace's routes, retired ones included.",
          response: { 200: RouteList, ...errors },
        },
      },
      async (req, reply) => {
        const workspaceId = sessionWorkspace(req, reply);
        if (workspaceId === undefined) return reply;
        return sendResult(reply, await controller.list(workspaceId));
      },
    );

    app.get(
      '/ai/routes/:alias',
      {
        schema: {
          tags: ['ai'],
          description: 'Every version of one route, newest first.',
          params: RouteParams,
          response: { 200: RouteHistory, ...lookupErrors },
        },
      },
      async (req, reply) => {
        const workspaceId = sessionWorkspace(req, reply);
        if (workspaceId === undefined) return reply;
        return sendResult(reply, await controller.history(workspaceId, req.params.alias));
      },
    );

    app.post(
      '/ai/routes/:alias',
      {
        bodyLimit: 16_384,
        schema: {
          tags: ['ai'],
          description:
            'Save a new version of a route: 1 to 8 steps, each a connection and model with structured output, a timeout and a fallback toggle. Send the version you edited as expectedVersion; a newer one is a 409 naming it. Answers with a step diff against the version it replaced. An audit event. With eval suites on, a route that has an eval gate (GET /ai/route-gates) needs `evidence`, two finished runs of its suite (one on the version being replaced, one on a version with exactly the new steps), and is refused with 409 route_eval_below_threshold when the pass rate drops more than the gate allows; `override` with a reason saves it anyway and is audited.',
          params: RouteParams,
          body: options.gated ? RouteSave : RouteInput,
          response: { 200: RouteChange, 413: ErrorBody, 422: ErrorBody, ...changeErrors },
        },
      },
      async (req, reply) => {
        const workspaceId = sessionWorkspace(req, reply);
        if (workspaceId === undefined) return reply;
        return sendResult(
          reply,
          await controller.save(workspaceId, req.params.alias, req.body, auditSourceFor(req)),
        );
      },
    );

    app.post(
      '/ai/routes/:alias/retire',
      {
        schema: {
          tags: ['ai'],
          description:
            'Retire a route by adding an empty retired version; calls naming it are refused, pinned ones too. Saving it again brings it back. An audit event.',
          params: RouteParams,
          body: RouteRetire,
          response: { 200: RouteChange, ...changeErrors },
        },
      },
      async (req, reply) => {
        const workspaceId = sessionWorkspace(req, reply);
        if (workspaceId === undefined) return reply;
        return sendResult(
          reply,
          await controller.retire(workspaceId, req.params.alias, req.body, auditSourceFor(req)),
        );
      },
    );

    app.post(
      '/ai/routes/:alias/test',
      {
        bodyLimit: 1_024,
        schema: {
          tags: ['ai'],
          description:
            "Send one short fixed prompt through a route as the workspace's run key and report what came back: the connection and model that answered, the time taken and the first 200 characters, or the gateway's error code. A failed call is still a 200 with ok false; 409 run_key_missing means no run key was minted yet. The call is billed and logged like a run's. An audit event.",
          params: RouteParams,
          response: { 200: RouteTestResult, 409: ErrorBody, ...lookupErrors },
        },
      },
      async (req, reply) => {
        const workspaceId = sessionWorkspace(req, reply);
        if (workspaceId === undefined) return reply;
        return sendResult(
          reply,
          await controller.test(workspaceId, req.params.alias, auditSourceFor(req)),
        );
      },
    );
  };
}
