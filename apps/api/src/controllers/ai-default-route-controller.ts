import type { AiDefaultRoute, AiDefaultRouteWrite, ErrorBody } from '@relay/contract';
import type { AuditSource } from '../lib/audit-source.js';
import type { AiDefaultRouteService } from '../services/ai-default-route-service.js';
import { SUCCESS_STATUS, toErrorResult, type HttpResult } from './http-result.js';

export interface AiDefaultRouteController {
  get(workspaceId: string): Promise<HttpResult<AiDefaultRoute | ErrorBody>>;
  put(
    workspaceId: string,
    write: AiDefaultRouteWrite,
    source: AuditSource,
  ): Promise<HttpResult<AiDefaultRoute | ErrorBody>>;
}

export function createAiDefaultRouteController(
  service: AiDefaultRouteService,
): AiDefaultRouteController {
  return {
    async get(workspaceId) {
      const res = await service.get(workspaceId);
      if (!res.ok) return toErrorResult(res.error);
      return { status: SUCCESS_STATUS.getAiDefaultRoute, body: res.value };
    },
    async put(workspaceId, write, source) {
      const res = await service.put(workspaceId, write, source);
      if (!res.ok) return toErrorResult(res.error);
      return { status: SUCCESS_STATUS.putAiDefaultRoute, body: res.value };
    },
  };
}
