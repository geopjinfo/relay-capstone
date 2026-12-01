import type { BuilderView, ErrorBody, WorkflowUi, WorkflowUiResponse } from '@relay/contract';
import type { AuditSource } from '../lib/audit-source.js';
import type { BuilderService, BuilderUiView } from '../services/builder-service.js';
import { SUCCESS_STATUS, toErrorResult, type HttpResult } from './http-result.js';
import { toWorkflow } from './workflow-mappers.js';

/** The builder's routes (REQ-313): open a workflow in the editor, save its sidecar. */
export interface BuilderController {
  get(workflowId: string): Promise<HttpResult<BuilderView | ErrorBody>>;
  saveUi(
    workflowId: string,
    ui: WorkflowUi,
    ifMatch: number,
    source: AuditSource,
  ): Promise<HttpResult<WorkflowUiResponse | ErrorBody>>;
}

const toUi = (v: BuilderUiView): WorkflowUiResponse => ({
  ui: v.ui,
  revision: v.revision,
  updated_at: v.updatedAt?.toISOString() ?? null,
});

export function createBuilderController(service: BuilderService): BuilderController {
  return {
    async get(id) {
      const res = await service.get(id);
      return res.ok
        ? {
            status: SUCCESS_STATUS.getBuilder,
            body: { workflow: toWorkflow(res.value.workflow), ...toUi(res.value) },
          }
        : toErrorResult(res.error);
    },
    async saveUi(id, ui, ifMatch, source) {
      const res = await service.saveUi(id, ui, ifMatch, source);
      return res.ok
        ? { status: SUCCESS_STATUS.saveBuilderUi, body: toUi(res.value) }
        : toErrorResult(res.error);
    },
  };
}
