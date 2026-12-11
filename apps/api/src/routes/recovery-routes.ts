import {
  ErrorBody,
  RecoverRequest,
  RecoveryChild,
  RecoveryConflict,
  RecoveryCreated,
  RecoveryPreview,
  RunParams,
} from '@relay/contract';
import type { RouteRegistrar } from '../app.js';
import type { RecoveryController } from '../controllers/recovery-controller.js';
import { auditSourceFor } from './audit-source.js';
import { sendResult } from './send-result.js';

const errors = {
  400: ErrorBody,
  401: ErrorBody,
  403: ErrorBody,
  404: ErrorBody,
  429: ErrorBody,
  500: ErrorBody,
  503: ErrorBody,
};

export function recoveryRoutes(controller: RecoveryController): RouteRegistrar {
  return (app) => {
    app.get(
      '/runs/:runId/recover',
      {
        schema: {
          tags: ['runs'],
          params: RunParams,
          response: { 200: RecoveryPreview, ...errors },
        },
      },
      async (req, reply) => {
        void reply.header('Cache-Control', 'no-store');
        return sendResult(reply, await controller.preview(req.params.runId, auditSourceFor(req)));
      },
    );
    app.post(
      '/runs/:runId/recover',
      {
        schema: {
          tags: ['runs'],
          params: RunParams,
          body: RecoverRequest,
          response: { 200: RecoveryChild, 202: RecoveryCreated, 409: RecoveryConflict, ...errors },
        },
      },
      async (req, reply) =>
        sendResult(reply, await controller.confirm(req.params.runId, auditSourceFor(req))),
    );
  };
}
