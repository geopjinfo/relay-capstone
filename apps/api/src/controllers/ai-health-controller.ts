import type { AiHealth, AiHealthQuery, ErrorBody } from '@relay/contract';
import type { AiHealthService } from '../services/ai-health-service.js';
import { SUCCESS_STATUS, toErrorResult, type HttpResult } from './http-result.js';

export interface AiHealthController {
  health(workflowId: string, query: AiHealthQuery): Promise<HttpResult<AiHealth | ErrorBody>>;
}

export function createAiHealthController(service: AiHealthService): AiHealthController {
  return {
    async health(workflowId, query) {
      const res = await service.health(workflowId, query.days);
      if (!res.ok) return toErrorResult(res.error);
      const v = res.value;
      return {
        status: SUCCESS_STATUS.aiHealth,
        body: {
          workflow_id: v.workflowId,
          version: v.version,
          days: v.days,
          since: v.since.toISOString(),
          runs_read: v.runsRead,
          capped: v.capped,
          nodes: [...v.nodes],
        },
      };
    },
  };
}
