import type {
  ErrorBody,
  RecoveryChild,
  RecoveryConflict,
  RecoveryCreated,
  RecoveryPreview,
} from '@relay/contract';
import type { z } from 'zod';
import type { AuditSource } from '../lib/audit-source.js';
import type { RecoveryService } from '../services/recovery-service.js';
import { toErrorResult, type HttpResult } from './http-result.js';

type PreviewResponse = HttpResult<z.infer<typeof RecoveryPreview> | ErrorBody>;
type ConfirmResponse = HttpResult<
  z.infer<typeof RecoveryChild | typeof RecoveryCreated | typeof RecoveryConflict> | ErrorBody
>;

const missing = (runId: string) =>
  toErrorResult({
    code: 'not_found',
    message: `Run ${runId} not found`,
  });

export function createRecoveryController(service: RecoveryService) {
  return {
    async preview(runId: string): Promise<PreviewResponse> {
      const result = await service.recover(runId, { kind: 'preview' });
      return result.ok ? { status: 200, body: result.value.plan } : missing(runId);
    },

    async confirm(runId: string, actor: AuditSource): Promise<ConfirmResponse> {
      const result = await service.recover(runId, { kind: 'confirm', actor });
      if (!result.ok) return missing(runId);
      if (result.value.created !== undefined) {
        return { status: 202, body: result.value.created };
      }
      const { plan } = result.value;
      if (plan.outcome === 'existing_child') {
        return {
          status: 200,
          body: { run_id: plan.run_id, status: plan.status, recovery_of: plan.recovery_of },
        };
      }
      if (plan.outcome === 'eligible') throw new Error('confirmation returned a preview');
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
    },
  };
}

export type RecoveryController = ReturnType<typeof createRecoveryController>;
