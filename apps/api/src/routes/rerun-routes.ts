import { ErrorBody, RerunPreview, RerunRequest, RerunResponse, RunParams } from '@relay/contract';
import type { RouteRegistrar } from '../app.js';
import type { RerunController } from '../controllers/rerun-controller.js';
import { actorOf } from './auth-prehandler.js';
import { auditSourceFor } from './audit-source.js';
import { sendResult } from './send-result.js';

/**
 * Re-run as a new run (REQ-230, D-326). Production profile only, so the graded route set and
 * OpenAPI stay v1's. The body must say `confirm: true`.
 */
export function rerunRoutes(controller: RerunController): RouteRegistrar {
  return (app) => {
    app.get(
      '/runs/:runId/rerun/preview',
      {
        schema: {
          tags: ['runs'],
          description:
            'Previews side effects and approval gates from a finished source run without starting a re-run.',
          params: RunParams,
          response: {
            200: RerunPreview,
            400: ErrorBody,
            401: ErrorBody,
            403: ErrorBody,
            404: ErrorBody,
            409: ErrorBody,
            429: ErrorBody,
            500: ErrorBody,
            503: ErrorBody,
          },
        },
      },
      async (req, reply) => {
        if (actorOf(req)?.kind === 'demo_token') {
          reply.callNotFound();
          return reply;
        }
        return sendResult(reply, await controller.preview(req.params.runId));
      },
    );
    app.post(
      '/runs/:runId/rerun',
      {
        schema: {
          tags: ['runs'],
          description:
            'Starts a finished run again as a new run with its own id: new step keys, fresh ' +
            'approvals, and the original never reopens. Input is reused unless `input` is ' +
            "given; `version` is the original run's (default) or the current one. Side effects " +
            'the original made may happen again.',
          params: RunParams,
          body: RerunRequest,
          response: {
            202: RerunResponse,
            400: ErrorBody,
            401: ErrorBody,
            403: ErrorBody,
            404: ErrorBody,
            409: ErrorBody,
            413: ErrorBody,
            415: ErrorBody,
            422: ErrorBody,
            429: ErrorBody,
            500: ErrorBody,
            503: ErrorBody,
          },
        },
      },
      async (req, reply) =>
        sendResult(
          reply,
          await controller.rerun(req.params.runId, req.body, req.log, auditSourceFor(req)),
        ),
    );
  };
}
