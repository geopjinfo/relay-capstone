import type { ErrorBody } from '@relay/contract';
import type { Logger } from '../observability/logger.js';
import type { ReadinessService } from '../services/readiness-service.js';
import { SUCCESS_STATUS, toErrorResult, type HttpResult } from './http-result.js';

export interface OpsController {
  ready(log: Logger): Promise<HttpResult<{ status: 'ready' } | ErrorBody>>;
}

export function createOpsController(readiness: ReadinessService): OpsController {
  return {
    async ready(log) {
      const res = await readiness.check(log);
      return res.ok
        ? { status: SUCCESS_STATUS.ready, body: { status: 'ready' } }
        : toErrorResult(res.error);
    },
  };
}
