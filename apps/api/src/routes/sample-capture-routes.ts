import {
  CaptureBody,
  CaptureParams,
  CaptureReceipt,
  ErrorBody,
  SampleCapture,
  SampleCaptureCreateRequest,
  SampleCaptureOpened,
  SampleCaptureParams,
  WorkflowParams,
} from '@relay/contract';
import type { FastifyReply, FastifyRequest } from 'fastify';
import type { RouteRegistrar } from '../app.js';
import type { SampleCaptureController } from '../controllers/sample-capture-controller.js';
import { errorBody } from '../controllers/http-result.js';
import type { RateLimiter } from '../lib/rate-limiter.js';
import type { SecurityEventSink } from '../observability/security-events.js';
import { auditSourceFor } from './audit-source.js';
import { SAMPLE_BODY_BYTES } from './body-limits.js';
import { hookRateLimit } from './rate-limit-hooks.js';
import { sendResult } from './send-result.js';
import { setRequestTenant } from '../tenancy/request-tenant.js';

const reads = {
  400: ErrorBody,
  401: ErrorBody,
  403: ErrorBody,
  404: ErrorBody,
  500: ErrorBody,
  503: ErrorBody,
};

/**
 * Sample capture sessions (REQ-336), production only behind RELAY_SAMPLE_CAPTURE: a builder user
 * opens one and reads how it went. The public `/capture/{token}` is in `captureRoutes`.
 */
export function sampleCaptureRoutes(controller: SampleCaptureController): RouteRegistrar {
  return (app) => {
    app.post(
      '/workflows/:workflowId/sample-captures',
      {
        schema: {
          tags: ['builder'],
          description:
            'Opens a capture session: `path` takes one request within 10 minutes, whose JSON body becomes a trigger sample named `name` (marked as personal data). It starts no run. The token is shown only here.',
          params: WorkflowParams,
          body: SampleCaptureCreateRequest,
          response: { 201: SampleCaptureOpened, ...reads, 415: ErrorBody },
        },
      },
      async (req, reply) =>
        sendResult(
          reply,
          await controller.open(req.params.workflowId, req.body, auditSourceFor(req)),
        ),
    );
    app.get(
      '/workflows/:workflowId/sample-captures/:captureId',
      {
        schema: {
          tags: ['builder'],
          description:
            "A capture session's status: `waiting`, `captured` (with the sample's id) or `expired`.",
          params: SampleCaptureParams,
          response: { 200: SampleCapture, ...reads },
        },
      },
      async (req, reply) =>
        sendResult(reply, await controller.get(req.params.workflowId, req.params.captureId)),
    );
  };
}

/**
 * `POST /capture/{token}`: public, the token is the only credential and works once. Limited per
 * client address with `/hooks`' own limit, and never logged (the request line shows the route).
 */
export function captureRoutes(
  controller: SampleCaptureController,
  opts: {
    readonly limiter: RateLimiter | null;
    readonly events?: SecurityEventSink;
    /** Multi mode (REQ-713): the workspace a token belongs to, set before the limiter reads it. */
    readonly tenantOf?: (token: string) => Promise<string | null>;
  },
): RouteRegistrar {
  const limited = opts.limiter === null ? {} : { 429: ErrorBody };
  const { tenantOf } = opts;
  const resolveTenant = async (req: FastifyRequest, reply: FastifyReply): Promise<void> => {
    if (tenantOf === undefined) return;
    const token: unknown =
      typeof req.params === 'object' && req.params !== null
        ? Reflect.get(req.params, 'token')
        : undefined;
    const workspaceId = typeof token === 'string' ? await tenantOf(token) : null;
    if (workspaceId === null) {
      void reply.header('cache-control', 'no-store');
      await reply.code(404).send(errorBody({ code: 'not_found', message: 'Unknown capture' }));
      return;
    }
    setRequestTenant({ workspaceId });
  };
  // The limit comes first, so probing unknown tokens counts against the address (REQ-766).
  const onRequest = [
    ...(opts.limiter === null ? [] : [hookRateLimit(opts.limiter, opts.events)]),
    ...(tenantOf === undefined ? [] : [resolveTenant]),
  ];
  return (app) => {
    app.post(
      '/capture/:token',
      {
        bodyLimit: SAMPLE_BODY_BYTES,
        onRequest,
        schema: {
          tags: ['builder'],
          description:
            'Sends one sample to a capture session a builder user opened. The JSON object body is kept as a trigger sample; no run starts. A wrong, used or expired address is 404.',
          params: CaptureParams,
          body: CaptureBody,
          response: {
            202: CaptureReceipt,
            400: ErrorBody,
            404: ErrorBody,
            409: ErrorBody,
            413: ErrorBody,
            415: ErrorBody,
            500: ErrorBody,
            503: ErrorBody,
            ...limited,
          },
        },
      },
      async (req, reply) => {
        void reply.header('cache-control', 'no-store');
        return sendResult(reply, await controller.receive(req.params.token, req.body));
      },
    );
  };
}
