import type {
  ErrorBody,
  Run,
  RunAcknowledgement,
  RunList,
  RunOverview,
  Step,
} from '@relay/contract';
import type { AuditSource } from '../lib/audit-source.js';
import type { RunListRequest, RunService } from '../services/run-service.js';
import { SUCCESS_STATUS, toErrorResult, type HttpResult } from './http-result.js';
import { toRun, toRunList, toRunOverview, toStep } from './run-mappers.js';

export interface RunController {
  get(runId: string, summary?: boolean): Promise<HttpResult<Run | RunOverview | ErrorBody>>;
  getStep(runId: string, stepSeq: number): Promise<HttpResult<Step | ErrorBody>>;
  list(req: RunListRequest): Promise<HttpResult<RunList | ErrorBody>>;
  acknowledge(
    runId: string,
    source: AuditSource,
  ): Promise<HttpResult<RunAcknowledgement | ErrorBody>>;
}

export function createRunController(service: RunService): RunController {
  return {
    async get(runId, summary = false) {
      const res = await service.get(runId, { summary });
      if (!res.ok) return toErrorResult(res.error);
      return {
        status: SUCCESS_STATUS.getRun,
        body: summary ? toRunOverview(res.value) : toRun(res.value),
      };
    },
    async getStep(runId, stepSeq) {
      const res = await service.getStep(runId, stepSeq);
      return res.ok
        ? { status: SUCCESS_STATUS.getStep, body: toStep(res.value.step, res.value.approvalId) }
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
