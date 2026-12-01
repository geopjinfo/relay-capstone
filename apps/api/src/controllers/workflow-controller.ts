import type {
  ErrorBody,
  ValidateResponse,
  Workflow,
  WorkflowDefinition,
  WorkflowPage,
  WorkflowSummary,
} from '@relay/contract';
import type { AuditSource } from '../lib/audit-source.js';
import type { Logger } from '../observability/logger.js';
import type { WorkflowService } from '../services/workflow-service.js';
import { locateIssue } from '../lib/issue-location.js';
import { SUCCESS_STATUS, toErrorResult, type HttpResult } from './http-result.js';
import { toWorkflow, toWorkflowSummary } from './workflow-mappers.js';

type Res<T> = Promise<HttpResult<T | ErrorBody>>;

export interface WorkflowController {
  list(): Res<WorkflowSummary[]>;
  listPage(req: { readonly limit: number; readonly cursor?: string }): Res<WorkflowPage>;
  get(id: string): Res<Workflow>;
  create(body: WorkflowDefinition, log: Logger, source: AuditSource): Res<Workflow>;
  update(id: string, body: WorkflowDefinition, log: Logger, source: AuditSource): Res<Workflow>;
  publish(id: string, log: Logger, source: AuditSource): Res<Workflow>;
  validate(body: WorkflowDefinition): HttpResult<ValidateResponse>;
}

export function createWorkflowController(service: WorkflowService): WorkflowController {
  return {
    async list() {
      const res = await service.list();
      return res.ok
        ? { status: SUCCESS_STATUS.listWorkflows, body: res.value.map(toWorkflowSummary) }
        : toErrorResult(res.error);
    },
    async listPage(req) {
      const res = await service.listPage(req);
      return res.ok
        ? {
            status: SUCCESS_STATUS.listWorkflows,
            body: {
              workflows: res.value.workflows.map(toWorkflowSummary),
              next_cursor: res.value.nextCursor,
            },
          }
        : toErrorResult(res.error);
    },
    async get(id) {
      const res = await service.get(id);
      return res.ok
        ? { status: SUCCESS_STATUS.getWorkflow, body: toWorkflow(res.value) }
        : toErrorResult(res.error);
    },
    async create(body, log, source) {
      const res = await service.create(body, log, source);
      return res.ok
        ? { status: SUCCESS_STATUS.createWorkflow, body: toWorkflow(res.value) }
        : toErrorResult(res.error);
    },
    async update(id, body, log, source) {
      const res = await service.update(id, body, log, source);
      return res.ok
        ? { status: SUCCESS_STATUS.updateWorkflow, body: toWorkflow(res.value) }
        : toErrorResult(res.error);
    },
    validate(body) {
      const { errors, warnings, lint } = service.validate(body);
      return {
        status: SUCCESS_STATUS.validateWorkflow,
        body: {
          valid: errors.length === 0,
          errors: errors.map((e) => ({ ...e, ...locateIssue(body, e.path) })),
          warnings: warnings.map(({ pathNodeIds, ...w }) => ({
            ...w,
            ...locateIssue(body, w.path),
            ...(pathNodeIds === undefined ? {} : { path_node_ids: [...pathNodeIds] }),
          })),
          lint: lint.map((l) => ({
            code: l.code,
            path: l.path,
            ...locateIssue(body, l.path),
            message: l.message,
          })),
        },
      };
    },
    async publish(id, log, source) {
      const res = await service.publish(id, log, source);
      return res.ok
        ? {
            status: SUCCESS_STATUS.publishWorkflow,
            body: toWorkflow(res.value.workflow, res.value.warnings),
          }
        : toErrorResult(res.error);
    },
  };
}
