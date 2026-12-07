import type {
  AiBudgetChange,
  AiBudgetKeyQuery,
  AiBudgets,
  AiBudgetUpdate,
  ErrorBody,
} from '@relay/contract';
import type { AuditSource } from '../lib/audit-source.js';
import type { AiBudgetKey, AiBudgetService } from '../services/ai-budget-service.js';
import { SUCCESS_STATUS, toErrorResult, type HttpResult } from './http-result.js';

/** A workspace's AI budgets (REQ-417). */
export interface AiBudgetController {
  list(): Promise<HttpResult<AiBudgets | ErrorBody>>;
  put(body: AiBudgetUpdate, source: AuditSource): Promise<HttpResult<AiBudgetChange | ErrorBody>>;
  remove(
    query: AiBudgetKeyQuery,
    source: AuditSource,
  ): Promise<HttpResult<AiBudgetChange | ErrorBody>>;
}

const keyOf = (scope: AiBudgetKey['scope'], workflowId: string | undefined): AiBudgetKey => ({
  scope,
  workflowId: workflowId ?? '',
});

export function createAiBudgetController(service: AiBudgetService): AiBudgetController {
  return {
    async list() {
      const res = await service.list();
      if (!res.ok) return toErrorResult(res.error);
      return {
        status: SUCCESS_STATUS.listAiBudgets,
        body: {
          month_start: res.value.monthStart.toISOString(),
          budgets: res.value.budgets.map((b) => ({
            scope: b.scope,
            workflow_id: b.workflowId === '' ? null : b.workflowId,
            limit_micros: b.limitMicros,
            spent_micros: b.spentMicros,
            updated_at: b.updatedAt.toISOString(),
            updated_by: b.updatedBy,
          })),
        },
      };
    },
    async put(body, source) {
      const res = await service.put(keyOf(body.scope, body.workflow_id), body.limit_micros, source);
      if (!res.ok) return toErrorResult(res.error);
      return { status: SUCCESS_STATUS.putAiBudget, body: res.value };
    },
    async remove(query, source) {
      const res = await service.remove(keyOf(query.scope, query.workflowId), source);
      if (!res.ok) return toErrorResult(res.error);
      return { status: SUCCESS_STATUS.deleteAiBudget, body: res.value };
    },
  };
}
