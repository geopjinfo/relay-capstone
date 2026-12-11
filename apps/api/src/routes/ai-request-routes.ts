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
import { auditSourceFor } from './audit-source.js';
import { actorOf } from './auth-prehandler.js';
import type { FastifyRequest } from 'fastify';
import { sendResult } from './send-result.js';

const always = { 401: ErrorBody, 403: ErrorBody, 500: ErrorBody, 503: ErrorBody };

/**
 * The workspace a call acts for: a session's own, or the default one for a caller without a
 * session, as the log below reads it. Capture is per workspace (REQ-424 part five), so this is
 * also whose switch a change turns and whose bodies a read can reach.
 */
function workspaceOf(req: FastifyRequest, defaultWorkspaceId: string): string {
  const actor = actorOf(req);
  return actor?.kind === 'session' ? actor.workspaceId : defaultWorkspaceId;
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
      async (req, reply) =>
        sendResult(reply, await controller.list(workspaceOf(req, defaultWorkspaceId), req.query)),
    );
    app.get(
      '/ai/capture',
      {
        schema: {
          tags: ['ai'],
          description:
            'Whether the AI gateway stores prompt and answer text, and for how long. Owners and admins only.',
          response: { 200: AiCapture, ...always },
        },
      },
      async (req, reply) =>
        sendResult(reply, await controller.capture(workspaceOf(req, defaultWorkspaceId))),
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
            413: ErrorBody,
            415: ErrorBody,
            ...always,
          },
        },
      },
      async (req, reply) =>
        sendResult(
          reply,
          await controller.setCapture(
            workspaceOf(req, defaultWorkspaceId),
            req.body,
            auditSourceFor(req),
          ),
        ),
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
      async (req, reply) =>
        sendResult(
          reply,
          await controller.content(
            workspaceOf(req, defaultWorkspaceId),
            req.params.requestId,
            auditSourceFor(req),
          ),
        ),
    );
  };
}
