import type { CancelResponse, ErrorBody } from '@relay/contract';
import type { Logger } from '../observability/logger.js';
import type { CancelService } from '../services/cancel-service.js';
import { SUCCESS_STATUS, toErrorResult, type HttpResult } from './http-result.js';

export interface CancelController {
  cancel(runId: string, log: Logger): Promise<HttpResult<CancelResponse | ErrorBody>>;
}

export function createCancelController(service: CancelService): CancelController {
  return {
    async cancel(runId, log) {
      const res = await service.cancel(runId, log);
      if (!res.ok) return toErrorResult(res.error);
      const v = res.value;
      return {
        status: v.kind === 'ended' ? SUCCESS_STATUS.cancelEnded : SUCCESS_STATUS.cancelRequested,
        body: {
          run_id: v.runId,
          status: v.status,
          cancel_requested_at:
            v.cancelRequestedAt === null ? null : v.cancelRequestedAt.toISOString(),
        },
      };
    },
  };
}
