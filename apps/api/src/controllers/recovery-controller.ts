import type {
  ErrorBody,
  RecoveryChild,
  RecoveryConflict,
  RecoveryCreated,
  RecoveryPreview,
} from '@relay/contract';
import type { z } from 'zod';
import type { AuditSource } from '../lib/audit-source.js';
import { ORG_SUSPENDED, PAYMENT_OVERDUE } from '../lib/recovery-plan.js';
import type { RecoveryService } from '../services/recovery-service.js';
import { orgSuspendedFailure } from '../services/trigger-service.js';
import { toErrorResult, type HttpResult } from './http-result.js';

export type PreviewResponse = HttpResult<z.infer<typeof RecoveryPreview> | ErrorBody>;
export type ConfirmResponse = HttpResult<
  z.infer<typeof RecoveryChild | typeof RecoveryCreated | typeof RecoveryConflict> | ErrorBody
>;

const missing = (runId: string) =>
  toErrorResult({
    code: 'not_found',
    message: `Run ${runId} not found`,
  });

export function createRecoveryController(service: RecoveryService) {
  return {
    async preview(runId: string, actor: AuditSource): Promise<PreviewResponse> {
      const result = await service.recover(runId, { kind: 'preview', actor });
      return result.ok ? { status: 200, body: result.value.plan } : missing(runId);
    },

    async confirm(runId: string, actor: AuditSource): Promise<ConfirmResponse> {
      const result = await service.recover(runId, { kind: 'confirm', actor });
      return result.ok ? toConfirmResponse(runId, result.value) : missing(runId);
    },
  };
}

/** A confirmation's answer, shared with the trial's recover route (REQ-585). */
export function toConfirmResponse(
  runId: string,
  value: Extract<Awaited<ReturnType<RecoveryService['recover']>>, { ok: true }>['value'],
): ConfirmResponse {
  if (value.created !== undefined) return { status: 202, body: value.created };
  const { plan } = value;
  if (plan.outcome === 'existing_child') {
    return {
      status: 200,
      body: { run_id: plan.run_id, status: plan.status, recovery_of: plan.recovery_of },
    };
  }
  if (plan.outcome === 'eligible') throw new Error('confirmation returned a preview');
  if (plan.reason === 'queue_full' && value.heldCap !== undefined) {
    // REQ-385: the same refusal a held workflow's trigger gets.
    return toErrorResult({
      code: 'queue_full',
      message: `this workflow is on hold with ${String(value.heldCap)} or more runs waiting; retry after the hold is released`,
      retryAfterSeconds: HELD_RETRY_AFTER_SECONDS,
    });
  }
  if (plan.reason === ORG_SUSPENDED && value.suspendedAt !== undefined) {
    return toErrorResult(orgSuspendedFailure(value.suspendedAt));
  }
  if (value.planRefusal !== undefined) {
    // The recover 409 has no details in its schema; the message carries the use and the limit.
    const { code, message } = value.planRefusal;
    return toErrorResult({ code, message });
  }
  if (plan.reason === PAYMENT_OVERDUE) {
    return toErrorResult({
      code: 'forbidden',
      message: 'payment for this organization is overdue; recovery starts again once it is paid',
    });
  }
  if (plan.reason === 'queue_full') {
    return toErrorResult({
      code: 'queue_full',
      message: 'Too many runs are waiting for a worker; retry later',
      retryAfterSeconds: 30,
    });
  }
  return {
    status: 409,
    body: {
      error: {
        code: plan.reason,
        message: `Run ${runId} is ineligible for recovery (${plan.reason})`,
      },
    },
  };
}

/** As the trigger path's held refusal (wiring HELD_FULL_RETRY_AFTER_SECONDS). */
const HELD_RETRY_AFTER_SECONDS = 300;

export type RecoveryController = ReturnType<typeof createRecoveryController>;
