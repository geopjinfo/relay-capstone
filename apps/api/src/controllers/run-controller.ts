import type { ErrorBody, Run } from '@relay/contract';
import type { RunService } from '../services/run-service.js';
import { SUCCESS_STATUS, toErrorResult, type HttpResult } from './http-result.js';
import { toRun } from './run-mappers.js';

export interface RunController {
  get(runId: string): Promise<HttpResult<Run | ErrorBody>>;
}

export function createRunController(service: RunService): RunController {
  return {
    async get(runId) {
      const res = await service.get(runId);
      return res.ok
        ? { status: SUCCESS_STATUS.getRun, body: toRun(res.value) }
        : toErrorResult(res.error);
    },
  };
}
