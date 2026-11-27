import type { ErrorBody, Run, RunList } from '@relay/contract';
import type { RunListRequest, RunService } from '../services/run-service.js';
import { SUCCESS_STATUS, toErrorResult, type HttpResult } from './http-result.js';
import { toRun, toRunList } from './run-mappers.js';

export interface RunController {
  get(runId: string): Promise<HttpResult<Run | ErrorBody>>;
  list(req: RunListRequest): Promise<HttpResult<RunList | ErrorBody>>;
}

export function createRunController(service: RunService): RunController {
  return {
    async get(runId) {
      const res = await service.get(runId);
      return res.ok
        ? { status: SUCCESS_STATUS.getRun, body: toRun(res.value) }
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
