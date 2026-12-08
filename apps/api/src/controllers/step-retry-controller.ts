import type { ErrorBody, StepRetries } from '@relay/contract';
import type { StepRetryService } from '../services/step-retry-service.js';
import { SUCCESS_STATUS, toErrorResult, type HttpResult } from './http-result.js';

export interface StepRetryController {
  explain(runId: string, stepSeq: number): Promise<HttpResult<StepRetries | ErrorBody>>;
}

export function createStepRetryController(service: StepRetryService): StepRetryController {
  return {
    async explain(runId, stepSeq) {
      const res = await service.explain(runId, stepSeq);
      return res.ok
        ? { status: SUCCESS_STATUS.getStepRetries, body: res.value }
        : toErrorResult(res.error);
    },
  };
}
