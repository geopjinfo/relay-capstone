import type {
  ErrorBody,
  SaveWorkspaceTemplateRequest,
  TemplatePreview,
  TemplatePreviewRequest,
  WorkspaceTemplate,
  WorkspaceTemplateList,
} from '@relay/contract';
import type { AuditSource } from '../lib/audit-source.js';
import type { Logger } from '../observability/logger.js';
import type {
  WorkspaceTemplateService,
  WorkspaceTemplateSummaryView,
  WorkspaceTemplateView,
} from '../services/workspace-template-service.js';
import { SUCCESS_STATUS, toErrorResult, type HttpResult } from './http-result.js';

type Res<T> = Promise<HttpResult<T | ErrorBody>>;

export interface WorkspaceTemplateController {
  preview(workflowId: string, body: TemplatePreviewRequest, log: Logger): Res<TemplatePreview>;
  save(
    body: SaveWorkspaceTemplateRequest,
    actor: string,
    source: AuditSource,
    log: Logger,
  ): Res<WorkspaceTemplate>;
  list(): Res<WorkspaceTemplateList>;
  get(id: string): Res<WorkspaceTemplate>;
  remove(id: string, source: AuditSource): Res<null>;
}

const summary = (t: WorkspaceTemplateSummaryView | WorkspaceTemplateView) => ({
  id: t.id,
  name: t.name,
  source_workflow_id: t.sourceWorkflowId,
  created_by: t.createdBy,
  created_at: t.createdAt.toISOString(),
});

export function createWorkspaceTemplateController(
  service: WorkspaceTemplateService,
): WorkspaceTemplateController {
  return {
    async preview(workflowId, body, log) {
      const res = await service.preview(
        workflowId,
        { templateId: body.template_id, ...(body.name === undefined ? {} : { name: body.name }) },
        log,
      );
      if (!res.ok) return toErrorResult(res.error);
      return {
        status: SUCCESS_STATUS.previewWorkspaceTemplate,
        body: {
          manifest: res.value.manifest,
          changes: [...res.value.changes],
          left_out: res.value.leftOut.map((l) => ({ ...l })),
          preview_sha256: res.value.previewSha256,
        },
      };
    },
    async save(body, actor, source, log) {
      const res = await service.save(
        {
          workflowId: body.workflow_id,
          templateId: body.template_id,
          previewSha256: body.preview_sha256,
          ...(body.name === undefined ? {} : { name: body.name }),
        },
        actor,
        source,
        log,
      );
      if (!res.ok) return toErrorResult(res.error);
      return {
        status: SUCCESS_STATUS.saveWorkspaceTemplate,
        body: { ...summary(res.value), manifest: res.value.manifest },
      };
    },
    async list() {
      const res = await service.list();
      if (!res.ok) return toErrorResult(res.error);
      return {
        status: SUCCESS_STATUS.listWorkspaceTemplates,
        body: { templates: res.value.map(summary) },
      };
    },
    async get(id) {
      const res = await service.get(id);
      if (!res.ok) return toErrorResult(res.error);
      return {
        status: SUCCESS_STATUS.getWorkspaceTemplate,
        body: { ...summary(res.value), manifest: res.value.manifest },
      };
    },
    async remove(id, source) {
      const res = await service.remove(id, source);
      return res.ok
        ? { status: SUCCESS_STATUS.deleteWorkspaceTemplate, body: null }
        : toErrorResult(res.error);
    },
  };
}
