import type { EnvironmentResponse, ErrorBody, PromotionBundle } from '@relay/contract';
import type { AuditSource } from '../lib/audit-source.js';
import { promotedWire } from '../lib/promotion-definition.js';
import type { PromotionService } from '../services/promotion-service.js';
import { SUCCESS_STATUS, toErrorResult, type HttpResult } from './http-result.js';

type Res<T> = Promise<HttpResult<T | ErrorBody>>;

export interface PromotionController {
  environment(): Res<EnvironmentResponse>;
  exportVersion(workflowId: string, version: number, source: AuditSource): Res<PromotionBundle>;
}

/** Promotion between deployments (REQ-590). */
export function createPromotionController(service: PromotionService): PromotionController {
  return {
    environment: () =>
      Promise.resolve({
        status: SUCCESS_STATUS.getEnvironment,
        body: { environment: service.environment() },
      }),
    async exportVersion(workflowId, version, source) {
      const res = await service.exportVersion(workflowId, version, source);
      if (!res.ok) return toErrorResult(res.error);
      const e = res.value;
      return {
        status: SUCCESS_STATUS.exportPromotion,
        body: {
          format: 'relay.promotion/1',
          source: {
            environment: e.environment,
            workflow_id: e.workflowId,
            version: e.version,
            exported_at: e.exportedAt.toISOString(),
            exported_by: e.exportedBy,
          },
          definition: promotedWire(e.definition),
          definition_sha256: e.definitionSha256,
          needs: { secrets: [...e.secrets], connections: [...e.connections] },
        },
      };
    },
  };
}
