import { z } from 'zod';
import { ErrorBody, WorkflowRisk, WorkflowRiskQuery } from '@relay/contract';
import type { RouteRegistrar } from '../app.js';
import type { WorkflowRiskController } from '../controllers/workflow-risk-controller.js';
import { sendResult } from './send-result.js';

/** A workflow's risk score (REQ-601), production profile only, so graded stays v1's. */
export function workflowRiskRoutes(controller: WorkflowRiskController): RouteRegistrar {
  return (app) => {
    app.get(
      '/workflows/:workflowId/risk',
      {
        schema: {
          tags: ['workflows'],
          description:
            'What a workflow version touches against what guards it, scored by a fixed rubric ' +
            'into low, medium or high with the reasons listed.',
          params: z.strictObject({ workflowId: z.string().min(1).max(100) }),
          querystring: WorkflowRiskQuery,
          response: {
            200: WorkflowRisk,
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
        sendResult(reply, await controller.risk(req.params.workflowId, req.query)),
    );
  };
}
