import type { ErrorBody } from '@relay/contract';
import type { AuditSource } from '../lib/audit-source.js';
import type {
  RouteChange,
  RouteHistory,
  RouteInput,
  RouteList,
  RouteRetire,
} from '../lib/gateway-admin-client.js';
import type { AiRouteService } from '../services/ai-route-service.js';
import { SUCCESS_STATUS, toErrorResult, type HttpResult } from './http-result.js';

export interface AiRouteController {
  list(workspaceId: string): Promise<HttpResult<RouteList | ErrorBody>>;
  history(workspaceId: string, alias: string): Promise<HttpResult<RouteHistory | ErrorBody>>;
  save(
    workspaceId: string,
    alias: string,
    input: RouteInput,
    source: AuditSource,
  ): Promise<HttpResult<RouteChange | ErrorBody>>;
  retire(
    workspaceId: string,
    alias: string,
    input: RouteRetire,
    source: AuditSource,
  ): Promise<HttpResult<RouteChange | ErrorBody>>;
}

// Routes name the workspace's connections; no shared cache should keep them.
const NO_STORE = { 'cache-control': 'no-store' };

export function createAiRouteController(service: AiRouteService): AiRouteController {
  return {
    async list(workspaceId) {
      const res = await service.list(workspaceId);
      if (!res.ok) return toErrorResult(res.error);
      return { status: SUCCESS_STATUS.listAiRoutes, body: res.value, headers: NO_STORE };
    },
    async history(workspaceId, alias) {
      const res = await service.history(workspaceId, alias);
      if (!res.ok) return toErrorResult(res.error);
      return { status: SUCCESS_STATUS.getAiRoute, body: res.value, headers: NO_STORE };
    },
    async save(workspaceId, alias, input, source) {
      const res = await service.save(workspaceId, alias, input, source);
      if (!res.ok) return toErrorResult(res.error);
      return { status: SUCCESS_STATUS.saveAiRoute, body: res.value, headers: NO_STORE };
    },
    async retire(workspaceId, alias, input, source) {
      const res = await service.retire(workspaceId, alias, input, source);
      if (!res.ok) return toErrorResult(res.error);
      return { status: SUCCESS_STATUS.retireAiRoute, body: res.value, headers: NO_STORE };
    },
  };
}
