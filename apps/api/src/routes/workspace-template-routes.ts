import {
  ErrorBody,
  NoBody,
  SaveWorkspaceTemplateRequest,
  TemplatePreview,
  TemplatePreviewRequest,
  WorkflowParams,
  WorkspaceTemplate,
  WorkspaceTemplateList,
  WorkspaceTemplateParams,
} from '@relay/contract';
import type { RouteRegistrar } from '../app.js';
import type { WorkspaceTemplateController } from '../controllers/workspace-template-controller.js';
import type { Actor } from '../lib/permissions.js';
import { auditSourceFor } from './audit-source.js';
import { actorOf } from './auth-prehandler.js';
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

/** Who saved a template, named as Git links name their author (REQ-504). */
function authorOf(actor: Actor | undefined): string {
  if (actor === undefined || actor.kind === 'demo_token') return 'demo-token';
  return actor.kind === 'session' ? actor.userId : actor.keyId;
}

/** Workspace templates (REQ-345). Production profile with RELAY_WORKSPACE_TEMPLATES only. */
export function workspaceTemplateRoutes(controller: WorkspaceTemplateController): RouteRegistrar {
  return (app) => {
    app.post(
      '/workflows/:workflowId/template-preview',
      {
        schema: {
          tags: ['templates'],
          description:
            'Shows the template this workflow would be saved as, without saving it: secrets ' +
            'replaced by `[Redacted]` (each becomes a field to fill in), up to 5 trigger samples ' +
            'with every string replaced by a placeholder and re-run in the simulator, and the ' +
            'list of what changed. Send `preview_sha256` to POST /workspace-templates to save it.',
          params: WorkflowParams,
          body: TemplatePreviewRequest,
          response: { 200: TemplatePreview, ...writes },
        },
      },
      async (req, reply) =>
        sendResult(reply, await controller.preview(req.params.workflowId, req.body, req.log)),
    );
    app.get(
      '/workspace-templates',
      {
        schema: {
          tags: ['templates'],
          description: "This workspace's saved templates, newest first.",
          response: { 200: WorkspaceTemplateList, ...reads },
        },
      },
      async (_req, reply) => sendResult(reply, await controller.list()),
    );
    app.post(
      '/workspace-templates',
      {
        schema: {
          tags: ['templates'],
          description:
            'Saves the template a preview showed. The workflow is previewed again and saved ' +
            'only when the result has the same `preview_sha256`; otherwise 409 ' +
            '`template_preview_stale`. 409 `template_exists` for a taken or built-in id.',
          body: SaveWorkspaceTemplateRequest,
          response: { 201: WorkspaceTemplate, ...writes },
        },
      },
      async (req, reply) =>
        sendResult(
          reply,
          await controller.save(req.body, authorOf(actorOf(req)), auditSourceFor(req), req.log),
        ),
    );
    app.get(
      '/workspace-templates/:templateId',
      {
        schema: {
          tags: ['templates'],
          description: 'One saved template with its manifest.',
          params: WorkspaceTemplateParams,
          response: { 200: WorkspaceTemplate, ...reads },
        },
      },
      async (req, reply) => sendResult(reply, await controller.get(req.params.templateId)),
    );
    app.delete(
      '/workspace-templates/:templateId',
      {
        schema: {
          tags: ['templates'],
          description: 'Deletes a saved template. Drafts made from it stay.',
          params: WorkspaceTemplateParams,
          response: { 204: NoBody, ...reads },
        },
      },
      async (req, reply) =>
        sendResult(reply, await controller.remove(req.params.templateId, auditSourceFor(req))),
    );
  };
}
