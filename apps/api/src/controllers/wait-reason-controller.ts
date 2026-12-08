import type { ErrorBody, RunWaitReason } from '@relay/contract';
import type { WaitReasonService } from '../services/wait-reason-service.js';
import { SUCCESS_STATUS, toErrorResult, type HttpResult } from './http-result.js';

export interface WaitReasonController {
  get(runId: string): Promise<HttpResult<RunWaitReason | ErrorBody>>;
}

export function createWaitReasonController(service: WaitReasonService): WaitReasonController {
  return {
    async get(runId) {
      const res = await service.of(runId);
      if (!res.ok) return toErrorResult(res.error);
      const r = res.value;
      return {
        status: SUCCESS_STATUS.getRunWaitReason,
        body: {
          waiting:
            r === null ? null : { kind: r.kind, key: r.key, limit: r.limit, leased: r.leased },
        },
      };
    },
  };
}
