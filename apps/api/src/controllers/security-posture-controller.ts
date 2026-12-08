import type {
  AcceptRiskRequest,
  ErrorBody,
  SecurityAcceptanceList,
  SecurityAcceptance,
  SecurityPostureResponse,
} from '@relay/contract';
import type { AuditSource } from '../lib/audit-source.js';
import type { SecurityAcceptanceService } from '../services/security-acceptance-service.js';
import type { AcceptanceView } from '../services/security-posture-service.js';
import type { SecurityPostureService } from '../services/security-posture-service.js';
import { toWireEvent } from './audit-controller.js';
import { SUCCESS_STATUS, toErrorResult, type HttpResult } from './http-result.js';

export function toWireAcceptance(a: AcceptanceView): SecurityAcceptance {
  return {
    id: a.id,
    code: a.code,
    subject: a.subject,
    reason: a.reason,
    review_at: a.reviewAt === null ? null : a.reviewAt.toISOString(),
    accepted_by: a.acceptedBy,
    accepted_at: a.acceptedAt.toISOString(),
  };
}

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
            acceptance: w.acceptance === null ? null : toWireAcceptance(w.acceptance),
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

export interface SecurityAcceptanceController {
  list(): Promise<HttpResult<SecurityAcceptanceList | ErrorBody>>;
  accept(
    req: AcceptRiskRequest,
    source: AuditSource,
  ): Promise<HttpResult<SecurityAcceptance | ErrorBody>>;
  revoke(id: string, source: AuditSource): Promise<HttpResult<SecurityAcceptance | ErrorBody>>;
}

export function createSecurityAcceptanceController(
  service: SecurityAcceptanceService,
): SecurityAcceptanceController {
  return {
    async list() {
      const res = await service.list();
      if (!res.ok) return toErrorResult(res.error);
      return {
        status: SUCCESS_STATUS.securityAcceptances,
        body: {
          acceptances: res.value.map(toWireAcceptance),
        },
      };
    },
    async accept(req, source) {
      const res = await service.accept(req, source);
      if (!res.ok) return toErrorResult(res.error);
      return {
        // A warning already accepted answers 200 with the acceptance on file, writing nothing.
        status: res.value.created ? SUCCESS_STATUS.acceptRisk : SUCCESS_STATUS.securityAcceptances,
        body: toWireAcceptance(res.value.acceptance),
      };
    },
    async revoke(id, source) {
      const res = await service.revoke(id, source);
      if (!res.ok) return toErrorResult(res.error);
      return { status: SUCCESS_STATUS.revokeRisk, body: toWireAcceptance(res.value) };
    },
  };
}
