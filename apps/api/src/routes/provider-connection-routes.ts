import { ErrorBody } from '@relay/contract';
import { assertNever } from '@relay/engine';
import type { FastifyReply, FastifyRequest } from 'fastify';
import type { z } from 'zod';
import type { RouteRegistrar } from '../app.js';
import { errorBody, toErrorResult } from '../controllers/http-result.js';
import type {
  ConnectionAnswer,
  ConnectionRequest,
  ConnectionUnavailableReason,
  GatewayAdmin,
} from '../adapters/gateway-admin-client.js';
import {
  ProviderConnection,
  ProviderConnectionEnabled,
  ProviderConnectionHealthList,
  ProviderConnectionInput,
  ProviderConnectionList,
  ProviderConnectionParams,
  ProviderConnectionTest,
  ProviderModelList,
} from '../lib/gateway-schemas.js';
import type {
  ConnectionChange,
  ProviderConnectionAudit,
} from '../lib/provider-connection-audit.js';
import { auditSourceFor } from './audit-source.js';
import { actorOf } from './auth-prehandler.js';
import { sendResult } from './send-result.js';

/** Every code the unusable-answer line logs: an unavailable reason, a bad ok shape, or another kind. */
export type ConnectionLogReason =
  | ConnectionUnavailableReason
  | 'unexpected_shape'
  | Exclude<ConnectionAnswer['kind'], 'ok' | 'unavailable'>;

export function connectionLogReason(response: ConnectionAnswer): ConnectionLogReason {
  switch (response.kind) {
    case 'unavailable':
      return response.reason;
    // Only an ok answer can have a bad shape.
    case 'ok':
      return 'unexpected_shape';
    case 'refused':
    case 'not_found':
    case 'connection_limit':
    case 'rotation_in_progress':
    case 'key_limit':
      return response.kind;
    default:
      // A new answer kind fails to compile here instead of reaching the log untyped.
      return assertNever(response);
  }
}

type AuditedRequest = Extract<ConnectionRequest, { operation: ConnectionChange['operation'] }>;

function isAudited(request: ConnectionRequest): request is AuditedRequest {
  return (
    request.operation === 'register' ||
    request.operation === 'setEnabled' ||
    request.operation === 'test'
  );
}

/** The audit change a good answer makes and the body the caller gets; null for a bad shape. */
function auditedAnswer(
  request: AuditedRequest,
  body: unknown,
): { readonly change: ConnectionChange; readonly body: unknown } | null {
  if (request.operation === 'test') {
    const parsed = ProviderConnectionTest.safeParse(body);
    if (!parsed.success) return null;
    const change = { operation: 'test', connectionId: request.id, ok: parsed.data.ok } as const;
    return { change, body: parsed.data };
  }
  const parsed = ProviderConnection.safeParse(body);
  if (!parsed.success) return null;
  return { change: { operation: request.operation, connection: parsed.data }, body: parsed.data };
}

const errors = { 400: ErrorBody, 401: ErrorBody, 403: ErrorBody, 500: ErrorBody, 503: ErrorBody };
const lookupErrors = { ...errors, 404: ErrorBody };

export function providerConnectionRoutes(
  gateway: Pick<GatewayAdmin, 'connection'>,
  audit: ProviderConnectionAudit,
): RouteRegistrar {
  async function proxy(
    req: FastifyRequest,
    reply: FastifyReply,
    request: ConnectionRequest,
    schema: z.ZodType,
  ): Promise<FastifyReply> {
    void reply.header('cache-control', 'no-store');
    const actor = actorOf(req);
    if (actor?.kind !== 'session') {
      return sendResult(
        reply,
        toErrorResult({ code: 'forbidden', message: 'An admin session is required' }),
      );
    }
    const response = await gateway.connection(actor.workspaceId, request);
    if (response.kind === 'refused') {
      return sendResult(
        reply,
        toErrorResult({
          code: 'invalid_request',
          message: 'Provider URL or model is not allowlisted',
        }),
      );
    }
    if (response.kind === 'connection_limit') {
      return sendResult(
        reply,
        toErrorResult({
          code: 'connection_limit_reached',
          message: 'Workspace provider connection limit reached',
        }),
      );
    }
    if (response.kind === 'not_found') {
      return sendResult(
        reply,
        toErrorResult({ code: 'not_found', message: 'Connection not found' }),
      );
    }
    const audited = isAudited(request) ? request : null;
    if (response.kind === 'ok') {
      if (audited !== null) {
        const answer = auditedAnswer(audited, response.body);
        if (answer !== null) {
          // An audited call without its row is a 500, never a success (REQ-424).
          if (await audit.record(auditSourceFor(req), answer.change)) {
            return reply.code(200).send(answer.body);
          }
          return sendResult(
            reply,
            toErrorResult({ code: 'internal_error', message: 'Internal error' }),
          );
        }
      } else {
        const parsed = schema.safeParse(response.body);
        if (parsed.success) return reply.code(200).send(parsed.data);
      }
    }
    const reason = connectionLogReason(response);
    if (audited !== null) {
      audit.outcomeUnknown(
        audited.operation,
        audited.operation === 'register' ? null : audited.id,
        reason,
      );
    } else {
      req.log.warn({ reason }, 'provider connection request unavailable');
    }
    return sendResult(reply, toErrorResult({ code: 'internal_error', message: 'Internal error' }));
  }

  return (app) => {
    app.get(
      '/ai/connections',
      {
        schema: {
          tags: ['ai'],
          description: 'List provider connections for the signed-in workspace.',
          response: { 200: ProviderConnectionList, ...errors },
        },
      },
      async (req, reply) => proxy(req, reply, { operation: 'list' }, ProviderConnectionList),
    );

    app.get(
      '/ai/connections/health',
      {
        schema: {
          tags: ['ai'],
          description:
            "Each provider connection's breaker state and its last 5 minutes of calls, as the gateway saw them.",
          response: { 200: ProviderConnectionHealthList, ...errors },
        },
      },
      async (req, reply) =>
        proxy(req, reply, { operation: 'health' }, ProviderConnectionHealthList),
    );

    app.post(
      '/ai/connections',
      {
        bodyLimit: 16_384,
        errorHandler(error, req, reply) {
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
              .send(errorBody({ code: 'invalid_request', message: 'Invalid provider connection' }));
            return;
          }
          req.log.error('provider connection registration failed');
          void reply
            .code(500)
            .send(errorBody({ code: 'internal_error', message: 'Internal error' }));
        },
        schema: {
          tags: ['ai'],
          description: 'Register a disabled provider connection with a write-only key.',
          body: ProviderConnectionInput,
          response: { 200: ProviderConnection, 409: ErrorBody, 413: ErrorBody, ...errors },
        },
      },
      async (req, reply) =>
        proxy(req, reply, { operation: 'register', input: req.body }, ProviderConnection),
    );

    app.get(
      '/ai/connections/:connectionId/models',
      {
        schema: {
          tags: ['ai'],
          description:
            "List a provider connection's models with structured-output support, context size and price.",
          params: ProviderConnectionParams,
          response: { 200: ProviderModelList, ...lookupErrors },
        },
      },
      async (req, reply) =>
        proxy(req, reply, { operation: 'models', id: req.params.connectionId }, ProviderModelList),
    );

    app.post(
      '/ai/connections/:connectionId/test',
      {
        schema: {
          tags: ['ai'],
          description: 'Test a provider connection with its stored credential.',
          params: ProviderConnectionParams,
          response: { 200: ProviderConnectionTest, ...lookupErrors },
        },
      },
      async (req, reply) =>
        proxy(
          req,
          reply,
          { operation: 'test', id: req.params.connectionId },
          ProviderConnectionTest,
        ),
    );

    app.put(
      '/ai/connections/:connectionId/enabled',
      {
        schema: {
          tags: ['ai'],
          description: 'Enable or disable a provider connection.',
          params: ProviderConnectionParams,
          body: ProviderConnectionEnabled,
          response: { 200: ProviderConnection, ...lookupErrors },
        },
      },
      async (req, reply) =>
        proxy(
          req,
          reply,
          { operation: 'setEnabled', id: req.params.connectionId, enabled: req.body.enabled },
          ProviderConnection,
        ),
    );
  };
}
