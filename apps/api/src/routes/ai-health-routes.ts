import { z } from 'zod';
import { AiHealth, AiHealthQuery, ErrorBody } from '@relay/contract';
import type { RouteRegistrar } from '../app.js';
import type { AiHealthController } from '../controllers/ai-health-controller.js';
import { sendResult } from './send-result.js';

/** A workflow's `ai` step health (REQ-376), production profile only, so graded stays v1's. */
export function aiHealthRoutes(controller: AiHealthController): RouteRegistrar {
  return (app) => {
    app.get(
      '/workflows/:workflowId/ai-health',
      {
        schema: {
          tags: ['workflows'],
          description:
            'Pass, repair and failure counts, enum spread and token percentiles for each ai step ' +
            "over the workflow's newest runs in the window.",
          params: z.strictObject({ workflowId: z.string().min(1).max(100) }),
          querystring: AiHealthQuery,
          response: {
            200: AiHealth,
            400: ErrorBody,
            401: ErrorBody,
            403: ErrorBody,
            404: ErrorBody,
            500: ErrorBody,
            503: ErrorBody,
          },
        },
      },
      async (req, reply) =>
        sendResult(reply, await controller.health(req.params.workflowId, req.query)),
    );
  };
}
