import {
  BulkAction,
  BulkActionCreated,
  BulkActionParams,
  BulkCancelRequest,
  BulkRerunRequest,
  ErrorBody,
} from '@relay/contract';
import type { RouteRegistrar } from '../app.js';
import type { BulkActionController } from '../controllers/bulk-action-controller.js';
import { auditSourceFor } from './audit-source.js';
import { sendResult } from './send-result.js';

const ERRORS = {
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
} as const;

/**
 * Bulk cancel and re-run by filter (REQ-232, D-327). Production profile only. A request freezes
 * the runs its filter matches and answers 202 at once; the api works them in the background at
 * a capped rate, one run per transaction. `GET` shows progress; `stop` skips what is left.
 */
export function bulkActionRoutes(controller: BulkActionController): RouteRegistrar {
  return (app) => {
    app.post(
      '/bulk-actions/cancel',
      {
        schema: {
          tags: ['runs'],
          description:
            'Cancels every live run the filter matches (the GET /runs filters), in the ' +
            'background, as POST /runs/{runId}/cancel would. The set is fixed when asked.',
          body: BulkCancelRequest,
          response: { 202: BulkActionCreated, ...ERRORS },
        },
      },
      async (req, reply) =>
        sendResult(reply, await controller.cancel(req.body, req.log, auditSourceFor(req))),
    );
    app.post(
      '/bulk-actions/rerun',
      {
        schema: {
          tags: ['runs'],
          description:
            'Re-runs every finished run the filter matches, in the background, each as ' +
            'POST /runs/{runId}/rerun would with its own input. Side effects may happen again.',
          body: BulkRerunRequest,
          response: { 202: BulkActionCreated, ...ERRORS },
        },
      },
      async (req, reply) =>
        sendResult(reply, await controller.rerun(req.body, req.log, auditSourceFor(req))),
    );
    app.get(
      '/bulk-actions/:bulkActionId',
      {
        schema: {
          tags: ['runs'],
          description: 'A bulk action and how far it has got.',
          params: BulkActionParams,
          response: { 200: BulkAction, ...ERRORS },
        },
      },
      async (req, reply) => sendResult(reply, await controller.get(req.params.bulkActionId)),
    );
    app.post(
      '/bulk-actions/:bulkActionId/stop',
      {
        schema: {
          tags: ['runs'],
          description:
            'Stops a bulk action: runs not yet worked are skipped. A run being worked finishes.',
          params: BulkActionParams,
          response: { 200: BulkAction, ...ERRORS },
        },
      },
      async (req, reply) =>
        sendResult(
          reply,
          await controller.stop(req.params.bulkActionId, req.log, auditSourceFor(req)),
        ),
    );
  };
}
