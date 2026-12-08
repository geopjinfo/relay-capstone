import { ErrorBody, StepParams, StepRetries } from '@relay/contract';
import type { RouteRegistrar } from '../app.js';
import type { StepRetryController } from '../controllers/step-retry-controller.js';
import { sendResult } from './send-result.js';

const always = { 401: ErrorBody, 500: ErrorBody, 503: ErrorBody };

/** Production only (REQ-386): its own route, so the strict v1 step shape stays as it is. */
export function stepRetryRoutes(controller: StepRetryController): RouteRegistrar {
  return (app) => {
    app.get(
      '/runs/:runId/steps/:stepSeq/retries',
      {
        schema: {
          tags: ['runs'],
          description:
            'The retry policy a step ran under and, for each attempt, whether it was retried, ' +
            'its wait range, and why the last one stopped. Read from the trace; nothing is ' +
            'recorded for it.',
          params: StepParams,
          response: { 200: StepRetries, 400: ErrorBody, 404: ErrorBody, ...always },
        },
      },
      async (req, reply) =>
        sendResult(reply, await controller.explain(req.params.runId, req.params.stepSeq)),
    );
  };
}
