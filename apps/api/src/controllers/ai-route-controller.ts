import type { ErrorBody } from '@relay/contract';
import type { AuditSource } from '../lib/audit-source.js';
import type {
  RouteChange,
  RouteHistory,
  RouteInput,
  RouteList,
  RouteRetire,
  RouteTestResult,
} from '../lib/gateway-schemas.js';
import type { AiRouteGateService, RouteChangeProof } from '../services/ai-route-gate-service.js';
import { cacheRefusal, type AiRouteService } from '../services/ai-route-service.js';
import { SUCCESS_STATUS, toErrorResult, type HttpResult } from './http-result.js';

export interface AiRouteController {
  list(workspaceId: string): Promise<HttpResult<RouteList | ErrorBody>>;
  history(workspaceId: string, alias: string): Promise<HttpResult<RouteHistory | ErrorBody>>;
  save(
    workspaceId: string,
    alias: string,
    input: RouteInput & RouteChangeProof,
    source: AuditSource,
  ): Promise<HttpResult<RouteChange | ErrorBody>>;
  retire(
    workspaceId: string,
    alias: string,
    input: RouteRetire,
    source: AuditSource,
  ): Promise<HttpResult<RouteChange | ErrorBody>>;
  test(
    workspaceId: string,
    alias: string,
    source: AuditSource,
  ): Promise<HttpResult<RouteTestResult | ErrorBody>>;
}

// Routes name the workspace's connections; no shared cache should keep them.
const NO_STORE = { 'cache-control': 'no-store' };

/** `gate` is there with eval suites on (REQ-501 part two); without it saves are never gated. */
export function createAiRouteController(
  service: AiRouteService,
  gate?: Pick<AiRouteGateService, 'check'>,
): AiRouteController {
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
      const { evidence, override, ...route } = input;
      // A zero-retention route can't take the cache (REQ-422): refused before the gate runs evals.
      const refused = cacheRefusal(route);
      if (refused?.ok === false) return toErrorResult(refused.error);
      // Checked before the gateway hears of it: a refused change stores no version.
      const verdict = await gate?.check(workspaceId, alias, route, { evidence, override });
      if (verdict?.ok === false) return toErrorResult(verdict.error);
      const res = await service.save(workspaceId, alias, route, source, verdict?.value);
      if (!res.ok) return toErrorResult(res.error);
      return { status: SUCCESS_STATUS.saveAiRoute, body: res.value, headers: NO_STORE };
    },
    async retire(workspaceId, alias, input, source) {
      const res = await service.retire(workspaceId, alias, input, source);
      if (!res.ok) return toErrorResult(res.error);
      return { status: SUCCESS_STATUS.retireAiRoute, body: res.value, headers: NO_STORE };
    },
    async test(workspaceId, alias, source) {
      const res = await service.test(workspaceId, alias, source);
      if (!res.ok) return toErrorResult(res.error);
      return { status: SUCCESS_STATUS.testAiRoute, body: res.value, headers: NO_STORE };
    },
  };
}
