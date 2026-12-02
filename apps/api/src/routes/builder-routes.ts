import { z } from 'zod';
import {
  BuilderView,
  ErrorBody,
  WorkflowParams,
  WorkflowUiRequest,
  WorkflowUiResponse,
} from '@relay/contract';
import type { RouteRegistrar } from '../app.js';
import type { BuilderController } from '../controllers/builder-controller.js';
import { auditSourceFor } from './audit-source.js';
import { BUILDER_UI_BODY_BYTES } from './body-limits.js';
import { sendResult } from './send-result.js';

const reads = {
  400: ErrorBody,
  401: ErrorBody,
  403: ErrorBody,
  404: ErrorBody,
  500: ErrorBody,
  503: ErrorBody,
};
const writes = { ...reads, 409: ErrorBody, 413: ErrorBody, 415: ErrorBody };

// An ETag may arrive quoted or bare; both name the same revision.
const REVISION = /^(?:"(\d{1,15})"|(\d{1,15}))$/;

const SaveHeaders = z.looseObject({
  'if-match': z
    .string()
    .regex(REVISION)
    .describe(
      'The `revision` this save replaces, from the last read or save (0 when nothing is stored yet). A revision that is no longer current is a 409 `revision_conflict`.',
    ),
});

function revisionOf(header: string): number {
  const m = REVISION.exec(header);
  return Number(m?.[1] ?? m?.[2] ?? '-1');
}

/**
 * The no-code builder's copy of a workflow (REQ-313, ADR-0004). Production profile only, so the
 * graded route set and OpenAPI stay v1's. The definition itself still changes only through the
 * workflow routes; these read and save the layout beside it.
 */
export function builderRoutes(controller: BuilderController): RouteRegistrar {
  return (app) => {
    app.get(
      '/workflows/:workflowId/builder',
      {
        schema: {
          tags: ['builder'],
          description:
            'The workflow and its builder layout in one read. Layout for node ids the definition no longer has is left out.',
          params: WorkflowParams,
          response: { 200: BuilderView, ...reads },
        },
      },
      async (req, reply) => sendResult(reply, await controller.get(req.params.workflowId)),
    );
    app.put(
      '/workflows/:workflowId/builder/ui',
      {
        bodyLimit: BUILDER_UI_BODY_BYTES,
        schema: {
          tags: ['builder'],
          description:
            'Replaces the builder layout. Never changes the definition, a version or a run.',
          params: WorkflowParams,
          headers: SaveHeaders,
          body: WorkflowUiRequest,
          response: { 200: WorkflowUiResponse, ...writes },
        },
      },
      async (req, reply) =>
        sendResult(
          reply,
          await controller.saveUi(
            req.params.workflowId,
            req.body.ui,
            revisionOf(req.headers['if-match']),
            auditSourceFor(req),
          ),
        ),
    );
  };
}
