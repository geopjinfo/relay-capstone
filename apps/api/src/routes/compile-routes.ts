import {
  CompileDraftResponse,
  CompileRefusalResponse,
  CompileRequest,
  ErrorBody,
} from '@relay/contract';
import type { RouteRegistrar } from '../app.js';
import type { CompileController } from '../controllers/compile-controller.js';
import { auditSourceFor } from './audit-source.js';
import { sendResult } from './send-result.js';

/**
 * POST /workflows/compile (REQ-101). A platform route, so it needs the Bearer token (REQ-107).
 * Production adds 403 ai_key_required, sent only in multi mode (REQ-754); graded stays as it was.
 */
export function compileRoutes(controller: CompileController, production = false): RouteRegistrar {
  return (app) => {
    app.post(
      '/workflows/compile',
      {
        schema: {
          tags: ['workflows'],
          description:
            'Turns a plain-English description into a draft that uses catalog node types only, or a refusal. Off unless NL_COMPILER_ENABLED=true (404 feature_disabled). A draft still has to be published.',
          body: CompileRequest,
          response: {
            200: CompileRefusalResponse,
            201: CompileDraftResponse,
            400: ErrorBody,
            401: ErrorBody,
            ...(production ? { 403: ErrorBody } : {}),
            404: ErrorBody,
            409: ErrorBody,
            413: ErrorBody,
            415: ErrorBody,
            422: ErrorBody,
            500: ErrorBody,
            502: ErrorBody,
            503: ErrorBody,
          },
        },
      },
      async (req, reply) =>
        sendResult(
          reply,
          await controller.compile(req.body.description, req.log, auditSourceFor(req)),
        ),
    );
  };
}
