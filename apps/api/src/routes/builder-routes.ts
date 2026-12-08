import { z } from 'zod';
import {
  BuilderDraftRequest,
  BuilderDraftResponse,
  BuilderView,
  CompileRefusalResponse,
  CompileRequest,
  DescribedDraftResponse,
  ErrorBody,
  NoBody,
  WorkflowParams,
  WorkflowUiRequest,
  WorkflowUiResponse,
} from '@relay/contract';
import type { RouteRegistrar } from '../app.js';
import type { BuilderController } from '../controllers/builder-controller.js';
import { auditSourceFor } from './audit-source.js';
import {
  BUILDER_DRAFT_BODY_BYTES,
  BUILDER_UI_BODY_BYTES,
  DESCRIBE_BODY_BYTES,
  EMPTY_BODY_BYTES,
} from './body-limits.js';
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

const DraftHeaders = z.looseObject({
  'if-match': z
    .string()
    .regex(REVISION)
    .describe(
      "The draft's `revision` from the last read or save (0 to start one). Anything else is a 409 `revision_conflict`.",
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
    app.get(
      '/workflows/:workflowId/builder/draft',
      {
        schema: {
          tags: ['builder'],
          description:
            "The builder's autosaved draft, or null. Secrets read back as [Redacted], as on GET /workflows/{id}.",
          params: WorkflowParams,
          response: { 200: BuilderDraftResponse, ...reads },
        },
      },
      async (req, reply) => sendResult(reply, await controller.getDraft(req.params.workflowId)),
    );
    app.put(
      '/workflows/:workflowId/builder/draft',
      {
        bodyLimit: BUILDER_DRAFT_BODY_BYTES,
        schema: {
          tags: ['builder'],
          description:
            'Autosaves a definition, possibly half built, and its layout. Never writes the workflow, its status or a version, so a published workflow keeps serving.',
          params: WorkflowParams,
          headers: DraftHeaders,
          body: BuilderDraftRequest,
          response: { 200: BuilderDraftResponse, ...writes },
        },
      },
      async (req, reply) =>
        sendResult(
          reply,
          await controller.saveDraft(
            req.params.workflowId,
            req.body,
            revisionOf(req.headers['if-match']),
            auditSourceFor(req),
          ),
        ),
    );
    app.post(
      '/workflows/:workflowId/builder/draft/commit',
      {
        bodyLimit: EMPTY_BODY_BYTES,
        schema: {
          tags: ['builder'],
          description:
            "Makes the draft the workflow's definition and layout in one transaction, as PUT /workflows/{id} would (a published workflow goes back to draft unless RELAY_LIVE_EDIT is on), then deletes the draft. 409 `workflow_changed` if the workflow changed after the draft started.",
          params: WorkflowParams,
          headers: DraftHeaders,
          body: NoBody,
          response: { 200: BuilderView, ...writes },
        },
      },
      async (req, reply) =>
        sendResult(
          reply,
          await controller.commitDraft(
            req.params.workflowId,
            revisionOf(req.headers['if-match']),
            req.log,
            auditSourceFor(req),
          ),
        ),
    );
    app.post(
      '/workflows/:workflowId/builder/draft/compile',
      {
        bodyLimit: DESCRIBE_BODY_BYTES,
        schema: {
          tags: ['builder'],
          description:
            "Compiles a plain-English description into this workflow's builder draft (REQ-562), replacing the draft at the given revision. The workflow, its versions and its runs don't change; the draft still has to be committed and published. A refusal writes nothing. Off unless NL_COMPILER_ENABLED=true (404 feature_disabled).",
          params: WorkflowParams,
          headers: DraftHeaders,
          body: CompileRequest,
          response: {
            200: z.union([DescribedDraftResponse, CompileRefusalResponse]),
            ...writes,
            422: ErrorBody,
            502: ErrorBody,
          },
        },
      },
      async (req, reply) =>
        sendResult(
          reply,
          await controller.describeDraft(
            req.params.workflowId,
            req.body.description,
            revisionOf(req.headers['if-match']),
            req.log,
            auditSourceFor(req),
          ),
        ),
    );
    app.delete(
      '/workflows/:workflowId/builder/draft',
      {
        schema: {
          tags: ['builder'],
          description: 'Discards the draft at the given revision.',
          params: WorkflowParams,
          headers: DraftHeaders,
          response: { 204: NoBody, ...reads, 409: ErrorBody },
        },
      },
      async (req, reply) =>
        sendResult(
          reply,
          await controller.discardDraft(req.params.workflowId, revisionOf(req.headers['if-match'])),
        ),
    );
  };
}
