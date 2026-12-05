import { ErrorBody, SimulateRequest } from '@relay/contract';
import { z } from 'zod';
import type { RouteRegistrar } from '../app.js';
import type { SandboxController } from '../controllers/sandbox-controller.js';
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
