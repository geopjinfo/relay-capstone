import {
  AiCapture,
  AiCaptureChange,
  AiCaptureUpdate,
  AiRequestContent,
  AiRequestIdParams,
  AiRequestList,
  AiRequestListQuery,
  ErrorBody,
} from '@relay/contract';
import type { RouteRegistrar } from '../app.js';
import type { AiRequestController } from '../controllers/ai-request-controller.js';
import { toErrorResult } from '../controllers/http-result.js';
import { auditSourceFor } from './audit-source.js';
import { actorOf } from './auth-prehandler.js';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { sendResult } from './send-result.js';

const always = { 401: ErrorBody, 403: ErrorBody, 500: ErrorBody, 503: ErrorBody };

/**
 * Capture is one switch for the whole gateway and stores only unscoped calls, which belong to the
 * default workspace (D-910), so another workspace's session sees none of it: a 404 before the
 * gateway is asked, as for a route that isn't there.
 */
function outsideDefault(
  req: FastifyRequest,
  reply: FastifyReply,
  defaultWorkspaceId: string,
): boolean {
  const actor = actorOf(req);
  if (actor?.kind !== 'session' || actor.workspaceId === defaultWorkspaceId) return false;
  void sendResult(reply, toErrorResult({ code: 'not_found', message: 'Not found' }));
  return true;
}

/**
 * The AI gateway's request log through the api (REQ-419, ADR-0006): production with
 * RELAY_AI_GATEWAY on only, so the graded route set and OpenAPI stay v1's.
 */
export function aiRequestRoutes(
  controller: AiRequestController,
  defaultWorkspaceId: string,
): RouteRegistrar {
  return (app) => {
    app.get(
      '/ai/requests',
      {
        schema: {
          tags: ['ai'],
          description:
            "The AI gateway's calls, newest first, filtered and paged by cursor. Metadata only: never prompt or answer text.",
          querystring: AiRequestListQuery,
          response: {
            200: AiRequestList,
            400: ErrorBody,
            401: ErrorBody,
            403: ErrorBody,
            500: ErrorBody,
            503: ErrorBody,
          },
        },
      },
      async (req, reply) => {
        const actor = actorOf(req);
        const workspaceId = actor?.kind === 'session' ? actor.workspaceId : defaultWorkspaceId;
        return sendResult(reply, await controller.list(workspaceId, req.query));
      },
    );
    app.get(
      '/ai/capture',
      {
        schema: {
          tags: ['ai'],
          description:
            'Whether the AI gateway stores prompt and answer text, and for how long. Owners and admins only.',
          response: { 200: AiCapture, 404: ErrorBody, ...always },
        },
      },
      async (req, reply) => {
        if (outsideDefault(req, reply, defaultWorkspaceId)) return reply;
        return sendResult(reply, await controller.capture());
      },
    );
    app.put(
      '/ai/capture',
      {
        schema: {
          tags: ['ai'],
          description:
            'Turns prompt capture on or off or changes its retention. Owners and admins only; each change is an audit event.',
          body: AiCaptureUpdate,
          response: {
            200: AiCaptureChange,
            400: ErrorBody,
            404: ErrorBody,
            413: ErrorBody,
            415: ErrorBody,
            ...always,
          },
        },
      },
      async (req, reply) => {
        if (outsideDefault(req, reply, defaultWorkspaceId)) return reply;
        return sendResult(reply, await controller.setCapture(req.body, auditSourceFor(req)));
      },
    );
    app.get(
      '/ai/requests/:requestId/content',
      {
        schema: {
          tags: ['ai'],
          description:
            "One call's stored prompt and answer, with secret references masked. Owners and admins only; each read is an audit event.",
          params: AiRequestIdParams,
          response: { 200: AiRequestContent, 400: ErrorBody, 404: ErrorBody, ...always },
        },
      },
      async (req, reply) => {
        if (outsideDefault(req, reply, defaultWorkspaceId)) return reply;
        return sendResult(
          reply,
          await controller.content(req.params.requestId, auditSourceFor(req)),
        );
      },
    );
  };
}
