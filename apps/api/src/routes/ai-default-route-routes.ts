import { AiDefaultRoute, AiDefaultRouteWrite, ErrorBody } from '@relay/contract';
import type { FastifyReply, FastifyRequest } from 'fastify';
import type { RouteRegistrar } from '../app.js';
import type { AiDefaultRouteController } from '../controllers/ai-default-route-controller.js';
import { toErrorResult } from '../controllers/http-result.js';
import { auditSourceFor } from './audit-source.js';
import { actorOf } from './auth-prehandler.js';
import { sendResult } from './send-result.js';

const errors = { 401: ErrorBody, 403: ErrorBody, 500: ErrorBody, 503: ErrorBody };

/** The session's workspace, or the 403 already sent: routes belong to signed-in members. */
function sessionWorkspace(req: FastifyRequest, reply: FastifyReply): string | undefined {
  const actor = actorOf(req);
  if (actor?.kind === 'session') return actor.workspaceId;
  void sendResult(reply, toErrorResult({ code: 'forbidden', message: 'A session is required' }));
  return undefined;
}

/** The route the builder starts a new AI step on (REQ-416 part four, D-1642). */
export function aiDefaultRouteRoutes(controller: AiDefaultRouteController): RouteRegistrar {
  return (app) => {
    app.get(
      '/ai/default-route',
      {
        schema: {
          tags: ['ai'],
          description:
            "The workspace's default route: the route a new AI step starts on in the builder. Published workflows and runs never read it.",
          response: { 200: AiDefaultRoute, ...errors },
        },
      },
      async (req, reply) => {
        const workspaceId = sessionWorkspace(req, reply);
        if (workspaceId === undefined) return reply;
        return sendResult(reply, await controller.get(workspaceId));
      },
    );

    app.put(
      '/ai/default-route',
      {
        schema: {
          tags: ['ai'],
          description:
            'Set the default route, or clear it with null. The route must be live at the gateway. Send the version you read; a newer one is a 409. An audit event.',
          body: AiDefaultRouteWrite,
          response: { 200: AiDefaultRoute, 400: ErrorBody, 409: ErrorBody, ...errors },
        },
      },
      async (req, reply) => {
        const workspaceId = sessionWorkspace(req, reply);
        if (workspaceId === undefined) return reply;
        return sendResult(reply, await controller.put(workspaceId, req.body, auditSourceFor(req)));
      },
    );
  };
}
