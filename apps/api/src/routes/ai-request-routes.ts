import { AiRequestList, AiRequestListQuery, ErrorBody } from '@relay/contract';
import type { RouteRegistrar } from '../app.js';
import type { AiRequestController } from '../controllers/ai-request-controller.js';
import { sendResult } from './send-result.js';

/**
 * The AI gateway's request log through the api (REQ-419, ADR-0006): production with
 * RELAY_AI_GATEWAY on only, so the graded route set and OpenAPI stay v1's.
 */
export function aiRequestRoutes(controller: AiRequestController): RouteRegistrar {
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
      async (req, reply) => sendResult(reply, await controller.list(req.query)),
    );
  };
}
