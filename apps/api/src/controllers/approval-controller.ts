import type {
  Approval,
  ApprovalPage,
  ApprovalStatus,
  DecisionResponse,
  ErrorBody,
} from '@relay/contract';
import type { AuditSource } from '../lib/audit-source.js';
import type { Logger } from '../observability/logger.js';
import type {
  ApprovalPageRequest,
  ApprovalService,
  Decision,
  DecisionInput,
} from '../services/approval-service.js';
import { toApproval } from './approval-mappers.js';
import { SUCCESS_STATUS, toErrorResult, type HttpResult } from './http-result.js';

type Res<T> = Promise<HttpResult<T | ErrorBody>>;

export interface ApprovalController {
  list(status: ApprovalStatus | undefined): Res<Approval[]>;
  listPage(req: ApprovalPageRequest): Res<ApprovalPage>;
  get(id: string): Res<Approval>;
  decide(
    id: string,
    decision: Decision,
    input: DecisionInput,
    log: Logger,
    source: AuditSource,
  ): Res<DecisionResponse>;
}

export function createApprovalController(service: ApprovalService): ApprovalController {
  return {
    async list(status) {
      const res = await service.list(status);
      return res.ok
        ? { status: SUCCESS_STATUS.listApprovals, body: res.value.map(toApproval) }
        : toErrorResult(res.error);
    },
    async listPage(req) {
      const res = await service.listPage(req);
      return res.ok
        ? {
            status: SUCCESS_STATUS.listApprovals,
            body: {
              approvals: res.value.approvals.map(toApproval),
              next_cursor: res.value.nextCursor,
            },
          }
        : toErrorResult(res.error);
    },
    async get(id) {
      const res = await service.get(id);
      return res.ok
        ? { status: SUCCESS_STATUS.getApproval, body: toApproval(res.value) }
        : toErrorResult(res.error);
    },
    async decide(id, decision, input, log, source) {
      const res = await service.decide(id, decision, input, log, source);
      return res.ok
        ? {
            status: SUCCESS_STATUS.decideApproval,
            body: { ...toApproval(res.value.approval), run_status: res.value.runStatus },
          }
        : toErrorResult(res.error);
    },
  };
}
