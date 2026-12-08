import {
  ErrorBody,
  GatewayKey,
  GatewayKeyInput,
  GatewayKeyList,
  GatewayKeyParams,
  MintedGatewayKey,
} from '@relay/contract';
import type { FastifyReply, FastifyRequest } from 'fastify';
import type { RouteRegistrar } from '../app.js';
import type { GatewayKeyController } from '../controllers/gateway-key-controller.js';
import { toErrorResult } from '../controllers/http-result.js';
import { auditSourceFor } from './audit-source.js';
import { actorOf } from './auth-prehandler.js';
import { sendResult } from './send-result.js';

const errors = {
  400: ErrorBody,
  401: ErrorBody,
  403: ErrorBody,
  404: ErrorBody,
  500: ErrorBody,
  503: ErrorBody,
};

/** The session's workspace, or the 403 already sent: gateway keys belong to a signed-in admin. */
function sessionWorkspace(req: FastifyRequest, reply: FastifyReply): string | undefined {
  void reply.header('cache-control', 'no-store');
  const actor = actorOf(req);
  if (actor?.kind === 'session') return actor.workspaceId;
  void sendResult(
    reply,
    toErrorResult({ code: 'forbidden', message: 'An admin session is required' }),
  );
  return undefined;
}

/** Keys for apps outside Relay (REQ-423), proxied to the gateway and audited here. */
export function gatewayKeyRoutes(controller: GatewayKeyController): RouteRegistrar {
  return (app) => {
    app.get(
      '/ai/gateway-keys',
      {
        schema: {
          tags: ['ai'],
          description:
            "The workspace's gateway keys for apps outside Relay, active first, at most 100: label, routes, limits and this month's spend. Never the key.",
          response: { 200: GatewayKeyList, ...errors },
        },
      },
      async (req, reply) => {
        const workspaceId = sessionWorkspace(req, reply);
        if (workspaceId === undefined) return reply;
        return sendResult(reply, await controller.list(workspaceId));
      },
    );

    app.post(
      '/ai/gateway-keys',
      {
        bodyLimit: 16_384,
        schema: {
          tags: ['ai'],
          description:
            "Mint a gateway key scoped to routes the workspace's connections serve, with its own requests-per-minute and monthly budget. The answer is the only time the key is shown. At most 20 active keys. An audit event.",
          body: GatewayKeyInput,
          response: { 201: MintedGatewayKey, 409: ErrorBody, 413: ErrorBody, ...errors },
        },
      },
      async (req, reply) => {
        const workspaceId = sessionWorkspace(req, reply);
        if (workspaceId === undefined) return reply;
        return sendResult(reply, await controller.mint(workspaceId, req.body, auditSourceFor(req)));
      },
    );

    app.post(
      '/ai/gateway-keys/:keyId/revoke',
      {
        schema: {
          tags: ['ai'],
          description:
            'Revoke a gateway key from the next call on. Revoking twice keeps the first time. An audit event.',
          params: GatewayKeyParams,
          response: { 200: GatewayKey, ...errors },
        },
      },
      async (req, reply) => {
        const workspaceId = sessionWorkspace(req, reply);
        if (workspaceId === undefined) return reply;
        return sendResult(
          reply,
          await controller.revoke(workspaceId, req.params.keyId, auditSourceFor(req)),
        );
      },
    );
  };
}
