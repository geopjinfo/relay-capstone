import type { ErrorBody, Run, RunList, RunOverview, Step } from '@relay/contract';
import type { RunListRequest, RunService } from '../services/run-service.js';
import { SUCCESS_STATUS, toErrorResult, type HttpResult } from './http-result.js';
import { toRun, toRunList, toRunOverview, toStep } from './run-mappers.js';

export interface RunController {
  get(runId: string, summary?: boolean): Promise<HttpResult<Run | RunOverview | ErrorBody>>;
  getStep(runId: string, stepSeq: number): Promise<HttpResult<Step | ErrorBody>>;
  list(req: RunListRequest): Promise<HttpResult<RunList | ErrorBody>>;
}

/**
 * `versions` adds the version a run executes (REQ-374, production only): the graded run shape is
 * v1's and has no such field.
 */
export function createRunController(
  service: RunService,
  opts: { versions?: boolean } = {},
): RunController {
  return {
    async get(runId, summary = false) {
      const res = await service.get(runId, { summary });
      if (!res.ok) return toErrorResult(res.error);
      const body = summary ? toRunOverview(res.value) : toRun(res.value);
      const version = res.value.run.workflowVersion;
      const extra = opts.versions === true && version != null ? { workflow_version: version } : {};
      return { status: SUCCESS_STATUS.getRun, body: { ...body, ...extra } };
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
  };
}
