import type { AiRouteGates, AiRouteGatesWrite, ErrorBody } from '@relay/contract';
import type { AuditSource } from '../lib/audit-source.js';
import type { AiRouteGateService } from '../services/ai-route-gate-service.js';
import { SUCCESS_STATUS, toErrorResult, type HttpResult } from './http-result.js';

export interface AiRouteGateController {
  get(workspaceId: string): Promise<HttpResult<AiRouteGates | ErrorBody>>;
  put(
    workspaceId: string,
    write: AiRouteGatesWrite,
    source: AuditSource,
  ): Promise<HttpResult<AiRouteGates | ErrorBody>>;
}

export function createAiRouteGateController(service: AiRouteGateService): AiRouteGateController {
  return {
    async get(workspaceId) {
      const res = await service.get(workspaceId);
      if (!res.ok) return toErrorResult(res.error);
      return { status: SUCCESS_STATUS.getAiRouteGates, body: res.value };
    },
    async put(workspaceId, write, source) {
      const res = await service.put(workspaceId, write, source);
      if (!res.ok) return toErrorResult(res.error);
      return { status: SUCCESS_STATUS.putAiRouteGates, body: res.value };
    },
  };
}
