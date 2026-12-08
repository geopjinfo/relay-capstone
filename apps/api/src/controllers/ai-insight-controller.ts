import type { AiInsightDigestList, AiInsights, ErrorBody } from '@relay/contract';
import { insightsWire } from '../lib/ai-insights-wire.js';
import type { AiInsightService } from '../services/ai-insight-service.js';
import type { AiInsightDigestService } from '../services/ai-insight-digest-service.js';
import { SUCCESS_STATUS, toErrorResult, type HttpResult } from './http-result.js';

export interface AiInsightController {
  insights(asOf?: string): Promise<HttpResult<AiInsights | ErrorBody>>;
  digests(): Promise<HttpResult<AiInsightDigestList | ErrorBody>>;
}

export function createAiInsightController(
  service: AiInsightService,
  digests: AiInsightDigestService,
): AiInsightController {
  return {
    async insights(asOf) {
      const res = await service.insights(asOf);
      if (!res.ok) return toErrorResult(res.error);
      return { status: SUCCESS_STATUS.getAiInsights, body: insightsWire(res.value) };
    },
    async digests() {
      const res = await digests.list();
      if (!res.ok) return toErrorResult(res.error);
      return {
        status: SUCCESS_STATUS.listAiInsightDigests,
        body: {
          digests: res.value.map((d) => ({
            id: d.id,
            from: d.weekFrom,
            to: d.weekTo,
            created_at: d.createdAt.toISOString(),
            insights: d.insights,
          })),
        },
      };
    },
  };
}
