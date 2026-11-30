import type { Approval, ApprovalStatus, DecisionResponse, ErrorBody } from '@relay/contract';
import type { Logger } from '../observability/logger.js';
import type { ApprovalService, Decision, DecisionInput } from '../services/approval-service.js';
import { toApproval } from './approval-mappers.js';
import { SUCCESS_STATUS, toErrorResult, type HttpResult } from './http-result.js';

type Res<T> = Promise<HttpResult<T | ErrorBody>>;

export interface ApprovalController {
  list(status: ApprovalStatus | undefined): Res<Approval[]>;
  decide(id: string, decision: Decision, input: DecisionInput, log: Logger): Res<DecisionResponse>;
}

export function createApprovalController(service: ApprovalService): ApprovalController {
  return {
    async list(status) {
      const res = await service.list(status);
      return res.ok
        ? { status: SUCCESS_STATUS.listApprovals, body: res.value.map(toApproval) }
        : toErrorResult(res.error);
    },
    async decide(id, decision, input, log) {
      const res = await service.decide(id, decision, input, log);
      return res.ok
        ? {
            status: SUCCESS_STATUS.decideApproval,
            body: { ...toApproval(res.value.approval), run_status: res.value.runStatus },
          }
        : toErrorResult(res.error);
    },
  };
}
