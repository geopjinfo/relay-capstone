import type { AiRequestList, AiRequestListQuery, ErrorBody } from '@relay/contract';
import type { AiRequestService } from '../services/ai-request-service.js';
import { SUCCESS_STATUS, toErrorResult, type HttpResult } from './http-result.js';

export interface AiRequestController {
  list(
    workspaceId: string,
    query: AiRequestListQuery,
  ): Promise<HttpResult<AiRequestList | ErrorBody>>;
}

/** The query back as the gateway's parameters; the names match, so only the values change. */
function paramsOf(q: AiRequestListQuery): Record<string, string> {
  const params: Record<string, string> = {};
  for (const [k, v] of Object.entries(q)) {
    if (v !== undefined) params[k] = String(v);
  }
  return params;
}

export function createAiRequestController(service: AiRequestService): AiRequestController {
  return {
    async list(workspaceId, query) {
      const res = await service.list({ ...paramsOf(query), workspace_id: workspaceId });
      if (!res.ok) return toErrorResult(res.error);
      return {
        status: SUCCESS_STATUS.listAiRequests,
        body: res.value,
        // Call metadata ties runs to keys and costs; no shared cache should keep it.
        headers: { 'cache-control': 'no-store' },
      };
    },
  };
}
