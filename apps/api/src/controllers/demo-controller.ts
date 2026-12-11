import type {
  DecisionResponse,
  DemoRunList,
  DemoVisitor,
  DemoWorkflowList,
  ErrorBody,
  Run,
  TriggerResponse,
} from '@relay/contract';
import type { AuditSource } from '../lib/audit-source.js';
import type { Logger } from '../observability/logger.js';
import type { Decision } from '../services/approval-service.js';
import type { DemoService } from '../services/demo-service.js';
import {
  toConfirmResponse,
  type ConfirmResponse,
  type PreviewResponse,
} from './recovery-controller.js';
import { toApproval } from './approval-mappers.js';
import { SUCCESS_STATUS, toErrorResult, type HttpResult } from './http-result.js';
import { toRun } from './run-mappers.js';

export interface DemoController {
  /** The visitor id a bearer token belongs to, or null when it isn't a live visitor token. */
  visitorFor(token: string): Promise<string | null>;
  addVisitor(address: string): Promise<HttpResult<DemoVisitor | ErrorBody>>;
  workflows(): Promise<HttpResult<DemoWorkflowList | ErrorBody>>;
  start(
    visitorId: string,
    workflowId: string,
    input: Readonly<Record<string, unknown>>,
    log: Logger,
    source: AuditSource,
  ): Promise<HttpResult<TriggerResponse | ErrorBody>>;
  runs(visitorId: string): Promise<HttpResult<DemoRunList | ErrorBody>>;
  run(visitorId: string, runId: string): Promise<HttpResult<Run | ErrorBody>>;
  decide(
    visitorId: string,
    runId: string,
    decision: Decision,
    log: Logger,
    source: AuditSource,
  ): Promise<HttpResult<DecisionResponse | ErrorBody>>;
  recoveryPreview(visitorId: string, runId: string, log: Logger): Promise<PreviewResponse>;
  recover(
    visitorId: string,
    runId: string,
    log: Logger,
    source: AuditSource,
  ): Promise<ConfirmResponse>;
}

export function createDemoController(service: DemoService): DemoController {
  return {
    async visitorFor(token) {
      return (await service.visitorFor(token))?.id ?? null;
    },
    async addVisitor(address) {
      const res = await service.addVisitor(address);
      if (!res.ok) return toErrorResult(res.error);
      return {
        status: SUCCESS_STATUS.addDemoVisitor,
        body: {
          visitor_id: res.value.visitorId,
          token: res.value.token,
          expires_at: res.value.expiresAt.toISOString(),
        },
        // The token is a credential: never cached on the way back.
        headers: { 'cache-control': 'no-store' },
      };
    },
    async workflows() {
      const res = await service.workflows();
      if (!res.ok) return toErrorResult(res.error);
      return {
        status: SUCCESS_STATUS.listDemoWorkflows,
        body: {
          workflows: res.value.map((w) => ({
            workflow_id: w.id,
            name: w.name,
            description: w.description,
          })),
        },
      };
    },
    async start(visitorId, workflowId, input, log, source) {
      const res = await service.start(visitorId, workflowId, input, log, source);
      if (!res.ok) return toErrorResult(res.error);
      return {
        status: SUCCESS_STATUS.startDemoRun,
        body: { run_id: res.value.runId, status: 'queued' },
      };
    },
    async runs(visitorId) {
      const res = await service.runs(visitorId);
      if (!res.ok) return toErrorResult(res.error);
      return {
        status: SUCCESS_STATUS.listDemoRuns,
        body: {
          runs: res.value.map((r) => ({
            run_id: r.runId,
            workflow_id: r.workflowId,
            status: r.status,
            created_at: r.createdAt.toISOString(),
            finished_at: r.finishedAt === null ? null : r.finishedAt.toISOString(),
          })),
        },
      };
    },
    async run(visitorId, runId) {
      const res = await service.run(visitorId, runId);
      return res.ok
        ? // Demo routes answer with the production run schema, so recovery fields stay in.
          { status: SUCCESS_STATUS.getDemoRun, body: toRun(res.value, { production: true }) }
        : toErrorResult(res.error);
    },
    async decide(visitorId, runId, decision, log, source) {
      const res = await service.decide(visitorId, runId, decision, log, source);
      return res.ok
        ? {
            status: SUCCESS_STATUS.decideDemoRun,
            body: { ...toApproval(res.value.approval), run_status: res.value.runStatus },
          }
        : toErrorResult(res.error);
    },
    async recoveryPreview(visitorId, runId, log) {
      const res = await service.recover(visitorId, runId, { kind: 'preview' }, log);
      return res.ok ? { status: 200, body: res.value.plan } : toErrorResult(res.error);
    },
    async recover(visitorId, runId, log, source) {
      const res = await service.recover(visitorId, runId, { kind: 'confirm', actor: source }, log);
      return res.ok ? toConfirmResponse(runId, res.value) : toErrorResult(res.error);
    },
  };
}
