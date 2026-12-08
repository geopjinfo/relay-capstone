import { ErrorBody, RunParams, RunWaitReason } from '@relay/contract';
import type { RouteRegistrar } from '../app.js';
import type { WaitReasonController } from '../controllers/wait-reason-controller.js';
import { sendResult } from './send-result.js';

const always = { 401: ErrorBody, 500: ErrorBody, 503: ErrorBody };

/**
 * A run's wait reason (REQ-382): production with RELAY_CONCURRENCY_KEYS only. A route of its own
 * rather than a field on the run, so strict readers of the run keep parsing it.
 */
export function waitReasonRoutes(controller: WaitReasonController): RouteRegistrar {
  return (app) => {
    app.get(
      '/runs/:runId/wait-reason',
      {
        schema: {
          tags: ['runs'],
          description:
            "Why a due run isn't being claimed, worked out now: its concurrency key's other runs " +
            'hold every lease the limit allows. waiting is null when nothing holds it back.',
          params: RunParams,
          response: { 200: RunWaitReason, 400: ErrorBody, 404: ErrorBody, ...always },
        },
      },
      async (req, reply) => sendResult(reply, await controller.get(req.params.runId)),
    );
  };
}
