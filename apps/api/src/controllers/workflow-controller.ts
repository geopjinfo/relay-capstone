import type { ErrorBody, Workflow, WorkflowDefinition, WorkflowSummary } from '@relay/contract';
import type { Logger } from '../observability/logger.js';
import type { WorkflowService } from '../services/workflow-service.js';
import { SUCCESS_STATUS, toErrorResult, type HttpResult } from './http-result.js';
import { toWorkflow, toWorkflowSummary } from './workflow-mappers.js';

type Res<T> = Promise<HttpResult<T | ErrorBody>>;

export interface WorkflowController {
  list(): Res<WorkflowSummary[]>;
  get(id: string): Res<Workflow>;
  create(body: WorkflowDefinition, log: Logger): Res<Workflow>;
  update(id: string, body: WorkflowDefinition, log: Logger): Res<Workflow>;
  publish(id: string, log: Logger): Res<Workflow>;
}

export function createWorkflowController(service: WorkflowService): WorkflowController {
  return {
    async list() {
      const res = await service.list();
      return res.ok
        ? { status: SUCCESS_STATUS.listWorkflows, body: res.value.map(toWorkflowSummary) }
        : toErrorResult(res.error);
    },
    async get(id) {
      const res = await service.get(id);
      return res.ok
        ? { status: SUCCESS_STATUS.getWorkflow, body: toWorkflow(res.value) }
        : toErrorResult(res.error);
    },
    async create(body, log) {
      const res = await service.create(body, log);
      return res.ok
        ? { status: SUCCESS_STATUS.createWorkflow, body: toWorkflow(res.value) }
        : toErrorResult(res.error);
    },
    async update(id, body, log) {
      const res = await service.update(id, body, log);
      return res.ok
        ? { status: SUCCESS_STATUS.updateWorkflow, body: toWorkflow(res.value) }
        : toErrorResult(res.error);
    },
    async publish(id, log) {
      const res = await service.publish(id, log);
      return res.ok
        ? {
            status: SUCCESS_STATUS.publishWorkflow,
            body: toWorkflow(res.value.workflow, res.value.warnings),
          }
        : toErrorResult(res.error);
    },
  };
}
