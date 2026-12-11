import type {
  ErrorBody,
  Run,
  RunAcknowledgement,
  ProductionRunList,
  RunList,
  RunOverview,
  RunVersion,
  Step,
} from '@relay/contract';
import type { AuditSource } from '../lib/audit-source.js';
import type { RunListRequest, RunService } from '../services/run-service.js';
import { SUCCESS_STATUS, toErrorResult, type HttpResult } from './http-result.js';
import { toRun, toRunList, toRunOverview, toStep } from './run-mappers.js';

export interface RunController {
  get(
    runId: string,
    summary?: boolean,
    showSecretBinding?: boolean,
    production?: boolean,
  ): Promise<HttpResult<Run | RunOverview | ErrorBody>>;
  getStep(
    runId: string,
    stepSeq: number,
    production?: boolean,
  ): Promise<HttpResult<Step | ErrorBody>>;
  version(runId: string): Promise<HttpResult<RunVersion | ErrorBody>>;
  list(req: RunListRequest): Promise<HttpResult<RunList | ProductionRunList | ErrorBody>>;
  acknowledge(
    runId: string,
    source: AuditSource,
  ): Promise<HttpResult<RunAcknowledgement | ErrorBody>>;
}

export function createRunController(service: RunService): RunController {
  return {
    async get(runId, summary = false, showSecretBinding = false, production = false) {
      const res = await service.get(runId, { summary, showSecretBinding });
      if (!res.ok) return toErrorResult(res.error);
      return {
        status: SUCCESS_STATUS.getRun,
        body: summary ? toRunOverview(res.value, { production }) : toRun(res.value, { production }),
      };
    },
    async version(runId) {
      const res = await service.version(runId);
      return res.ok
        ? {
            status: SUCCESS_STATUS.getRunVersion,
            body: {
              run_id: res.value.runId,
              workflow_id: res.value.workflowId,
              workflow_version: res.value.workflowVersion,
              current_version: res.value.currentVersion,
            },
          }
        : toErrorResult(res.error);
    },
    async getStep(runId, stepSeq, production = false) {
      const res = await service.getStep(runId, stepSeq);
      return res.ok
        ? {
            status: SUCCESS_STATUS.getStep,
            body: toStep(res.value.step, res.value.approvalId, { production }),
          }
        : toErrorResult(res.error);
    },
    async list(req) {
      const res = await service.list(req);
      return res.ok
        ? { status: SUCCESS_STATUS.listRuns, body: toRunList(res.value) }
        : toErrorResult(res.error);
    },
    async acknowledge(runId, source) {
      const res = await service.acknowledge(runId, source);
      return res.ok
        ? {
            status: SUCCESS_STATUS.acknowledgeRun,
            body: {
              run_id: res.value.runId,
              acknowledged_at: res.value.acknowledgedAt.toISOString(),
            },
          }
        : toErrorResult(res.error);
    },
  };
}
