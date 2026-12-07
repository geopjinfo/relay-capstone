import { ErrorBody } from '@relay/contract';
import type { FastifyReply, FastifyRequest } from 'fastify';
import type { RouteRegistrar } from '../app.js';
import { errorBody, toErrorResult } from '../controllers/http-result.js';
import type { ProviderKeyController } from '../controllers/provider-key-controller.js';
import {
  ProviderConnectionParams,
  ProviderKeyInput,
  ProviderKeyList,
  ProviderKeyParams,
} from '../lib/gateway-admin-client.js';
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

/** The session's workspace, or the 403 already sent: connections belong to a signed-in admin. */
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

/** Key rotation and revocation for provider connections (REQ-412), proxied to the gateway. */
export function providerKeyRoutes(controller: ProviderKeyController): RouteRegistrar {
  return (app) => {
    app.get(
      '/ai/connections/:connectionId/keys',
      {
        schema: {
          tags: ['ai'],
          description:
            "A provider connection's keys: state, last four characters, fingerprint, times and last error. Never the key.",
          params: ProviderConnectionParams,
          response: { 200: ProviderKeyList, ...errors },
        },
      },
      async (req, reply) => {
        const workspaceId = sessionWorkspace(req, reply);
        if (workspaceId === undefined) return reply;
        return sendResult(reply, await controller.keys(workspaceId, req.params.connectionId));
      },
    );

    app.post(
      '/ai/connections/:connectionId/keys',
      {
        bodyLimit: 16_384,
        errorHandler(error, req, reply) {
          // The body holds a key: no handler error may echo it.
          if (error.code === 'FST_ERR_CTP_BODY_TOO_LARGE') {
            void reply
              .code(413)
              .send(
                errorBody({ code: 'payload_too_large', message: 'Body is over the 16 KiB limit' }),
              );
            return;
          }
          if (error.statusCode === 400 || error.statusCode === 415) {
            void reply
              .code(400)
              .send(errorBody({ code: 'invalid_request', message: 'Invalid provider key' }));
            return;
          }
          req.log.error('provider key rotation failed');
          void reply
            .code(500)
            .send(errorBody({ code: 'internal_error', message: 'Internal error' }));
        },
        schema: {
          tags: ['ai'],
          description:
            "Add a write-only key as the connection's current key; the one it replaces stays active as the previous key until revoked. An audit event.",
          params: ProviderConnectionParams,
          body: ProviderKeyInput,
          response: { 200: ProviderKeyList, 409: ErrorBody, 413: ErrorBody, ...errors },
        },
      },
      async (req, reply) => {
        const workspaceId = sessionWorkspace(req, reply);
        if (workspaceId === undefined) return reply;
        return sendResult(
          reply,
          await controller.rotate(
            workspaceId,
            req.params.connectionId,
            req.body,
            auditSourceFor(req),
          ),
        );
      },
    );

    app.post(
      '/ai/connections/:connectionId/keys/:keyId/revoke',
      {
        schema: {
          tags: ['ai'],
          description:
            'Revoke one key from the next call on; revoking the current key promotes the previous one. An audit event.',
          params: ProviderKeyParams,
          response: { 200: ProviderKeyList, ...errors },
        },
      },
      async (req, reply) => {
        const workspaceId = sessionWorkspace(req, reply);
        if (workspaceId === undefined) return reply;
        return sendResult(
          reply,
          await controller.revoke(
            workspaceId,
            req.params.connectionId,
            req.params.keyId,
            auditSourceFor(req),
          ),
        );
      },
    );
  };
}
