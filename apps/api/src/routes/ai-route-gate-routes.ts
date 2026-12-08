import { AiRouteGates, AiRouteGatesWrite, ErrorBody } from '@relay/contract';
import type { FastifyReply, FastifyRequest } from 'fastify';
import type { RouteRegistrar } from '../app.js';
import type { AiRouteGateController } from '../controllers/ai-route-gate-controller.js';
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

/** Eval gates on route changes (REQ-501 part two, D-1679). */
export function aiRouteGateRoutes(controller: AiRouteGateController): RouteRegistrar {
  return (app) => {
    app.get(
      '/ai/route-gates',
      {
        schema: {
          tags: ['ai'],
          description:
            "The workspace's route gates: for each gated route, the eval suite its changes are scored on and the most pass-rate points a change may lose.",
          response: { 200: AiRouteGates, ...errors },
        },
      },
      async (req, reply) => {
        const workspaceId = sessionWorkspace(req, reply);
        if (workspaceId === undefined) return reply;
        return sendResult(reply, await controller.get(workspaceId));
      },
    );

    app.put(
      '/ai/route-gates',
      {
        schema: {
          tags: ['ai'],
          description:
            'Replace the route gates. Each names an eval suite of the workspace (else 400 on that gate) and max_drop_points, 0 to 100. Send the version you read; a newer one is a 409. An audit event.',
          body: AiRouteGatesWrite,
          response: { 200: AiRouteGates, 400: ErrorBody, 409: ErrorBody, ...errors },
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
