import type {
  BuilderDraftRequest,
  BuilderDraftResponse,
  BuilderView,
  CompileRefusalResponse,
  DescribedDraftResponse,
  ErrorBody,
  WorkflowUi,
  WorkflowUiResponse,
} from '@relay/contract';
import type { Logger } from '../observability/logger.js';
import type { AuditSource } from '../lib/audit-source.js';
import type {
  BuilderDraftView,
  BuilderService,
  BuilderUiView,
} from '../services/builder-service.js';
import type { DescribeDraftService } from '../services/describe-draft-service.js';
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
  getDraft(workflowId: string): Promise<HttpResult<BuilderDraftResponse | ErrorBody>>;
  saveDraft(
    workflowId: string,
    body: BuilderDraftRequest,
    ifMatch: number,
    source: AuditSource,
  ): Promise<HttpResult<BuilderDraftResponse | ErrorBody>>;
  commitDraft(
    workflowId: string,
    ifMatch: number,
    log: Logger,
    source: AuditSource,
  ): Promise<HttpResult<BuilderView | ErrorBody>>;
  discardDraft(workflowId: string, ifMatch: number): Promise<HttpResult<null | ErrorBody>>;
  describeDraft(
    workflowId: string,
    description: string,
    ifMatch: number,
    log: Logger,
    source: AuditSource,
  ): Promise<HttpResult<DescribedDraftResponse | CompileRefusalResponse | ErrorBody>>;
}

const toDraft = (v: BuilderDraftView): BuilderDraftResponse => ({
  draft:
    v.draft === null
      ? null
      : {
          definition: v.draft.definition,
          ui: v.draft.ui,
          revision: v.draft.revision,
          stale: v.draft.stale,
          updated_at: v.draft.updatedAt.toISOString(),
        },
  commit_unpublishes: v.commitUnpublishes,
});

const toUi = (v: BuilderUiView): WorkflowUiResponse => ({
  ui: v.ui,
  revision: v.revision,
  updated_at: v.updatedAt?.toISOString() ?? null,
});

/** `describe` is absent when NL_COMPILER_ENABLED is off: that route answers 404 (REQ-562). */
export function createBuilderController(
  service: BuilderService,
  describe?: DescribeDraftService,
): BuilderController {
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
    async getDraft(id) {
      const res = await service.getDraft(id);
      return res.ok
        ? { status: SUCCESS_STATUS.getBuilderDraft, body: toDraft(res.value) }
        : toErrorResult(res.error);
    },
    async saveDraft(id, body, ifMatch, source) {
      const res = await service.saveDraft(id, body, ifMatch, source);
      return res.ok
        ? { status: SUCCESS_STATUS.saveBuilderDraft, body: toDraft(res.value) }
        : toErrorResult(res.error);
    },
    async commitDraft(id, ifMatch, log, source) {
      const res = await service.commitDraft(id, ifMatch, log, source);
      return res.ok
        ? {
            status: SUCCESS_STATUS.commitBuilderDraft,
            body: { workflow: toWorkflow(res.value.workflow), ...toUi(res.value) },
          }
        : toErrorResult(res.error);
    },
    async discardDraft(id, ifMatch) {
      const res = await service.discardDraft(id, ifMatch);
      return res.ok
        ? { status: SUCCESS_STATUS.discardBuilderDraft, body: null }
        : toErrorResult(res.error);
    },
    async describeDraft(id, description, ifMatch, log, source) {
      if (describe === undefined) {
        return toErrorResult({
          code: 'feature_disabled',
          message: 'The NL compiler is off; set NL_COMPILER_ENABLED=true to use it',
        });
      }
      const res = await describe.describe(id, description, ifMatch, log, source);
      if (!res.ok) return toErrorResult(res.error);
      const out = res.value;
      const recorded = out.recorded === undefined ? {} : { recorded: out.recorded };
      return out.kind === 'draft'
        ? {
            status: SUCCESS_STATUS.describeBuilderDraft,
            body: {
              ...toDraft(out.view),
              explanation: out.explanation,
              warnings: [...out.warnings],
              ...(out.questions.length === 0 ? {} : { questions: [...out.questions] }),
              ...recorded,
            },
          }
        : {
            status: SUCCESS_STATUS.describeBuilderDraft,
            body: {
              refusal: { reason: out.reason, missing_capabilities: [...out.missing_capabilities] },
              ...recorded,
            },
          };
    },
  };
}
