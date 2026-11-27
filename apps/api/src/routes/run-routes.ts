import { ErrorBody, Run, RunParams } from '@relay/contract';
import type { RouteRegistrar } from '../app.js';
import type { RunController } from '../controllers/run-controller.js';
import { sendResult } from './send-result.js';

const always = { 401: ErrorBody, 500: ErrorBody, 503: ErrorBody };

/** Run reads (AC §3, REQ-022). Platform routes: behind the Bearer check. */
export function runRoutes(controller: RunController): RouteRegistrar {
  return (app) => {
    app.get(
      '/runs/:runId',
      {
        schema: {
          tags: ['runs'],
          params: RunParams,
          response: { 200: Run, 400: ErrorBody, 404: ErrorBody, ...always },
        },
      },
      async (req, reply) => sendResult(reply, await controller.get(req.params.runId)),
    );
  };
}
