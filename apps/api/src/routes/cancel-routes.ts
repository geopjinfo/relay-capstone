import { CancelResponse, ErrorBody, NoBody, RunParams } from '@relay/contract';
import type { RouteRegistrar } from '../app.js';
import type { CancelController } from '../controllers/cancel-controller.js';
import { auditSourceFor } from './audit-source.js';
import { sendResult } from './send-result.js';

/** `POST /runs/{id}/cancel` (AC §5, SAD 9h). A platform route, behind the Bearer check. */
export function cancelRoutes(controller: CancelController): RouteRegistrar {
  return (app) => {
    app.post(
      '/runs/:runId/cancel',
      {
        schema: {
          tags: ['runs'],
          params: RunParams,
          // The smoke test sends Content-Type: application/json with no body (REQ-020).
          body: NoBody,
          response: {
            200: CancelResponse,
            202: CancelResponse,
            400: ErrorBody,
            401: ErrorBody,
            404: ErrorBody,
            409: ErrorBody,
            415: ErrorBody,
            500: ErrorBody,
            503: ErrorBody,
          },
        },
      },
      async (req, reply) =>
        sendResult(reply, await controller.cancel(req.params.runId, req.log, auditSourceFor(req))),
    );
  };
}
