import type {
  DiscoveredWorkflow,
  DiscoveryPage,
  ErrorBody,
  ValidateResponse,
  Workflow,
  WorkflowDefinition,
  WorkflowPage,
  WorkflowSummary,
} from '@relay/contract';
import type { AuditSource } from '../lib/audit-source.js';
import type { Actor } from '../lib/permissions.js';
import type { Logger } from '../observability/logger.js';
import { locateIssue } from '../lib/issue-location.js';
import { triggerPath } from '../lib/workflow-facts.js';
import type { DiscoveredView, WorkflowService } from '../services/workflow-service.js';
import { planWarningHeader } from '../services/plan-gate.js';
import { SUCCESS_STATUS, toErrorResult, type HttpResult } from './http-result.js';
import { toWorkflow, toWorkflowSummary } from './workflow-mappers.js';

type Res<T> = Promise<HttpResult<T | ErrorBody>>;

// Built field by field from the serving version, so a secret or a node list can't slip through.
function toDiscovered({ serving, facts }: DiscoveredView): DiscoveredWorkflow {
  const def = serving.definition;
  return {
    id: serving.id,
    name: def.name,
    description: def.description ?? null,
    version: serving.version,
    trigger: { type: def.trigger.type, path: triggerPath(serving.id, def.trigger.type) },
    usage: def.usage === undefined ? null : structuredClone(def.usage),
    needs_approval: facts.needsApproval,
    side_effects: [...facts.sideEffects],
    ai_steps: facts.aiSteps,
  };
}

export interface WorkflowController {
  list(projectId?: string, withSubprojects?: boolean): Res<WorkflowSummary[]>;
  listPage(req: {
    readonly limit: number;
    readonly cursor?: string;
    readonly projectId?: string;
    readonly withSubprojects?: boolean;
  }): Res<WorkflowPage>;
  get(id: string): Res<Workflow>;
  discover(req: { readonly limit: number; readonly cursor?: string }): Res<DiscoveryPage>;
  create(body: WorkflowDefinition, log: Logger, source: AuditSource): Res<Workflow>;
  update(id: string, body: WorkflowDefinition, log: Logger, source: AuditSource): Res<Workflow>;
  publish(
    id: string,
    log: Logger,
    source: AuditSource,
    actor: Actor | undefined,
    clientIp: string,
  ): Res<Workflow>;
  validate(body: WorkflowDefinition): Promise<HttpResult<ValidateResponse>>;
}

export function createWorkflowController(service: WorkflowService): WorkflowController {
  return {
    async list(projectId, withSubprojects) {
      const res = await service.list(projectId, withSubprojects);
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
    async discover(req) {
      const res = await service.discover(req);
      return res.ok
        ? {
            status: SUCCESS_STATUS.discoverWorkflows,
            body: {
              workflows: res.value.workflows.map(toDiscovered),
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
      if (!res.ok) return toErrorResult(res.error);
      const warning = res.value.planWarning;
      return {
        status: SUCCESS_STATUS.createWorkflow,
        body: toWorkflow(res.value),
        ...(warning === undefined ? {} : { headers: planWarningHeader(warning) }),
      };
    },
    async update(id, body, log, source) {
      const res = await service.update(id, body, log, source);
      return res.ok
        ? { status: SUCCESS_STATUS.updateWorkflow, body: toWorkflow(res.value) }
        : toErrorResult(res.error);
    },
    async validate(body) {
      const { errors, warnings, lint } = await service.validate(body);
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
    async publish(id, log, source, actor, clientIp) {
      const res = await service.publish(id, log, source, actor, clientIp);
      return res.ok
        ? {
            status: SUCCESS_STATUS.publishWorkflow,
            body: toWorkflow(res.value.workflow, res.value.warnings),
          }
        : toErrorResult(res.error);
    },
  };
}
