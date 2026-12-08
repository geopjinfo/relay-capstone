import type {
  AiSpendAnomalies,
  AiSpendAnomaly,
  AiSpendAnomalyAcknowledged,
  ErrorBody,
} from '@relay/contract';
import type { AuditSource } from '../lib/audit-source.js';
import {
  narrowDriver,
  type SpendAnomaly,
  type SpendAnomalyService,
} from '../services/spend-anomaly-service.js';
import { SUCCESS_STATUS, toErrorResult, type HttpResult } from './http-result.js';

/** A workspace's AI spend anomaly flags (REQ-598). */
export interface SpendAnomalyController {
  list(limit?: number): Promise<HttpResult<AiSpendAnomalies | ErrorBody>>;
  acknowledge(
    id: string,
    source: AuditSource,
  ): Promise<HttpResult<AiSpendAnomalyAcknowledged | ErrorBody>>;
}

export function anomalyView(a: SpendAnomaly): AiSpendAnomaly {
  return {
    id: a.id,
    subject_kind: a.kind,
    subject: a.subject,
    day: a.day,
    metric: a.metric,
    value_micros: a.valueMicros,
    median_micros: a.medianMicros,
    score: a.score,
    driver: narrowDriver(a.driver),
    factors: a.factors,
    created_at: a.createdAt.toISOString(),
    acknowledged_at: a.acknowledgedAt?.toISOString() ?? null,
    acknowledged_by: a.acknowledgedBy,
  };
}

export function createSpendAnomalyController(service: SpendAnomalyService): SpendAnomalyController {
  return {
    async list(limit) {
      const res = await service.list(limit);
      if (!res.ok) return toErrorResult(res.error);
      return {
        status: SUCCESS_STATUS.listAiSpendAnomalies,
        body: { anomalies: res.value.map(anomalyView) },
      };
    },
    async acknowledge(id, source) {
      const res = await service.acknowledge(id, source);
      if (!res.ok) return toErrorResult(res.error);
      return {
        status: SUCCESS_STATUS.acknowledgeAiSpendAnomaly,
        body: { anomaly: anomalyView(res.value.anomaly), already: res.value.already },
      };
    },
  };
}
