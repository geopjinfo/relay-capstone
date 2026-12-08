import type { ErrorBody, SecurityPostureResponse } from '@relay/contract';
import type { SecurityPostureService } from '../services/security-posture-service.js';
import { toWireEvent } from './audit-controller.js';
import { SUCCESS_STATUS, toErrorResult, type HttpResult } from './http-result.js';

export interface SecurityPostureController {
  read(): Promise<HttpResult<SecurityPostureResponse | ErrorBody>>;
}

export function createSecurityPostureController(
  service: SecurityPostureService,
): SecurityPostureController {
  return {
    async read() {
      const res = await service.read();
      if (!res.ok) return toErrorResult(res.error);
      const v = res.value;
      return {
        status: SUCCESS_STATUS.securityPosture,
        body: {
          at: v.at.toISOString(),
          warnings: v.warnings.map((w) => ({
            code: w.code,
            severity: w.severity,
            target_type: w.targetType,
            target_id: w.targetId,
            version: w.version,
            path: w.path,
            message: w.message,
            fix: w.fix,
          })),
          workflow_risks: v.risks.map((r) => ({
            workflow_id: r.workflowId,
            version: r.version,
            level: r.level,
            score: r.score,
          })),
          truncated: v.truncated,
          security_events: v.securityEvents.map(toWireEvent),
          audit_highlights: v.auditHighlights.map(toWireEvent),
        },
      };
    },
  };
}
