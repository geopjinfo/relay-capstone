import {
  EraseRunRequest,
  EraseRunResponse,
  ErrorBody,
  RunParams,
  SubjectErasureRequest,
  SubjectErasureResponse,
} from '@relay/contract';
import type { RouteRegistrar } from '../app.js';
import type { ErasureController } from '../controllers/erasure-controller.js';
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
  429: ErrorBody,
  500: ErrorBody,
  503: ErrorBody,
} as const;

/**
 * Erasure by run and by subject (REQ-267 part two, D-329). Production profile with
 * RELAY_RETENTION on, owners and admins only, never an API key. Deletes as the purge role.
 */
export function erasureRoutes(controller: ErasureController): RouteRegistrar {
  return (app) => {
    app.post(
      '/runs/:runId/erase',
      {
        schema: {
          tags: ['runs'],
          description:
            'Deletes one finished run now, with its steps (prompts and model replies included) ' +
            'and approvals, whatever the retention. A live run is 409; one in use is 503 with ' +
            'Retry-After. Cannot be undone.',
          params: RunParams,
          body: EraseRunRequest,
          response: { 200: EraseRunResponse, ...ERRORS },
        },
      },
      async (req, reply) =>
        sendResult(
          reply,
          await controller.eraseRun(req.params.runId, req.log, auditSourceFor(req)),
        ),
    );
    app.post(
      '/data/erasure',
      {
        schema: {
          tags: ['settings'],
          description:
            'Deletes the finished runs whose stored data mentions `subject` (case-insensitive ' +
            'substring of run input and error, step input, output, error and attempts, approval ' +
            'message and comment), one batch per call. Repeat while `more` is true or `held` or ' +
            '`live` is above zero. The subject is not stored. Cannot be undone.',
          body: SubjectErasureRequest,
          response: { 200: SubjectErasureResponse, ...ERRORS },
        },
      },
      async (req, reply) =>
        sendResult(reply, await controller.eraseSubject(req.body, req.log, auditSourceFor(req))),
    );
  };
}
