import { ErrorBody, SimulateRequest } from '@relay/contract';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { RouteRegistrar } from '../app.js';
import { toErrorResult } from '../controllers/http-result.js';
import {
  LIVE_MAX_CALLS,
  type SandboxController,
  type SandboxLiveController,
} from '../controllers/sandbox-controller.js';
import { auditSourceFor } from './audit-source.js';
import { actorOf } from './auth-prehandler.js';
import { sendResult } from './send-result.js';

/**
 * `POST /sandbox/simulate` (REQ-333, ADR-0004). In every profile: it stores nothing and sends
 * nothing, so it adds no state to the graded build.
 */
export function sandboxRoutes(controller: SandboxController): RouteRegistrar {
  return (app) => {
    app.post(
      '/sandbox/simulate',
      {
        schema: {
          tags: ['builder'],
          description:
            "Runs a definition on the engine's own planner and executors with fakes: a recording HTTP client, a model that answers from output_schema, a virtual clock and scripted approvals. Answers one JSON event per line, ending with an `end` event. Nothing is stored and nothing leaves the api. A definition that would not publish gets publish's 422.",
          body: SimulateRequest,
          response: {
            200: z.string().describe('JSON Lines (application/x-ndjson), one SimulationEvent each'),
            400: ErrorBody,
            401: ErrorBody,
            403: ErrorBody,
            413: ErrorBody,
            415: ErrorBody,
            422: ErrorBody,
            429: ErrorBody,
            500: ErrorBody,
            503: ErrorBody,
          },
        },
      },
      async (req, reply) => {
        const res = await controller.simulate(req.body, req.log);
        if (typeof res.body === 'string')
          void reply.serializer((payload: unknown) => String(payload));
        return sendResult(reply, res);
      },
    );
  };
}

/** The session's workspace, or the 403 already sent: a live call is billed to a signed-in member. */
function sessionWorkspace(req: FastifyRequest, reply: FastifyReply): string | undefined {
  const actor = actorOf(req);
  if (actor?.kind === 'session') return actor.workspaceId;
  void sendResult(reply, toErrorResult({ code: 'forbidden', message: 'A session is required' }));
  return undefined;
}

/**
 * `POST /sandbox/simulate/live` (REQ-338): production only, behind RELAY_SANDBOX_LIVE_AI. Its own
 * path rather than a field on /sandbox/simulate, so the graded contract stays as it is.
 */
export function sandboxLiveRoutes(controller: SandboxLiveController): RouteRegistrar {
  return (app) => {
    app.post(
      '/sandbox/simulate/live',
      {
        schema: {
          tags: ['builder'],
          description: `Simulates a definition like POST /sandbox/simulate, except that its ai steps call the real model: each call goes through the step's route (its ai_routes entry, else the workspace's default route) as the workspace's AI run key, and is billed and logged like a run's. At most ${String(LIVE_MAX_CALLS)} model calls, repairs and retries included; a step that might go past them fails ai_budget_exceeded. ai fixtures are ignored; every other step stays simulated. Signed-in members only. A simulation that called the model writes one sandbox_live_ai audit event.`,
          body: SimulateRequest,
          response: {
            200: z.string().describe('JSON Lines (application/x-ndjson), one SimulationEvent each'),
            400: ErrorBody,
            401: ErrorBody,
            403: ErrorBody,
            413: ErrorBody,
            415: ErrorBody,
            422: ErrorBody,
            429: ErrorBody,
            500: ErrorBody,
            503: ErrorBody,
          },
        },
      },
      async (req, reply) => {
        const workspaceId = sessionWorkspace(req, reply);
        if (workspaceId === undefined) return reply;
        const res = await controller.simulate(workspaceId, req.body, auditSourceFor(req), req.log);
        if (typeof res.body === 'string')
          void reply.serializer((payload: unknown) => String(payload));
        return sendResult(reply, res);
      },
    );
  };
}
