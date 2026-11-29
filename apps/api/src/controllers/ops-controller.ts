import type { ErrorBody, FlagsResponse } from '@relay/contract';
import type { Logger } from '../observability/logger.js';
import type { ReadinessService } from '../services/readiness-service.js';
import { SUCCESS_STATUS, toErrorResult, type HttpResult } from './http-result.js';

export interface OpsController {
  ready(log: Logger): Promise<HttpResult<{ status: 'ready' } | ErrorBody>>;
  flags(): HttpResult<FlagsResponse>;
}

export function createOpsController(
  readiness: ReadinessService,
  flags: FlagsResponse,
): OpsController {
  return {
    flags() {
      return { status: SUCCESS_STATUS.flags, body: flags };
    },
    async ready(log) {
      const res = await readiness.check(log);
      return res.ok
        ? { status: SUCCESS_STATUS.ready, body: { status: 'ready' } }
        : toErrorResult(res.error);
    },
  };
}
