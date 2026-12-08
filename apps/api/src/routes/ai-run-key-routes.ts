import { AiRunKey, ErrorBody } from '@relay/contract';
import type { FastifyReply, FastifyRequest } from 'fastify';
import type { RouteRegistrar } from '../app.js';
import type { AiRunKeyController } from '../controllers/ai-run-key-controller.js';
import { toErrorResult } from '../controllers/http-result.js';
import { auditSourceFor } from './audit-source.js';
import { actorOf } from './auth-prehandler.js';
import { sendResult } from './send-result.js';

const errors = { 401: ErrorBody, 403: ErrorBody, 500: ErrorBody, 503: ErrorBody };

/** The session's workspace, or the 403 already sent: the run key belongs to signed-in members. */
function sessionWorkspace(req: FastifyRequest, reply: FastifyReply): string | undefined {
  void reply.header('cache-control', 'no-store');
  const actor = actorOf(req);
  if (actor?.kind === 'session') return actor.workspaceId;
  void sendResult(reply, toErrorResult({ code: 'forbidden', message: 'A session is required' }));
  return undefined;
}

/** The workspace's gateway run key, which its runs call routes with (REQ-416). */
export function aiRunKeyRoutes(controller: AiRunKeyController): RouteRegistrar {
  return (app) => {
    app.get(
      '/ai/run-key',
      {
        schema: {
          tags: ['ai'],
          description:
            "The workspace's run key: its gateway id, how many times it was minted and when. Never the key.",
          response: { 200: AiRunKey, 404: ErrorBody, ...errors },
        },
      },
      async (req, reply) => {
        const workspaceId = sessionWorkspace(req, reply);
        if (workspaceId === undefined) return reply;
        return sendResult(reply, await controller.get(workspaceId));
      },
    );

    app.post(
      '/ai/run-key',
      {
        schema: {
          tags: ['ai'],
          description:
            "Mint a new run key at the gateway and store it sealed under the workspace key. The old key stops working at once. Answers with the new key's id and generation, never the key. An audit event.",
          response: { 200: AiRunKey, 409: ErrorBody, ...errors },
        },
      },
      async (req, reply) => {
        const workspaceId = sessionWorkspace(req, reply);
        if (workspaceId === undefined) return reply;
        return sendResult(reply, await controller.mint(workspaceId, auditSourceFor(req)));
      },
    );
  };
}
