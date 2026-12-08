import type { ErrorBody, SimulateRequest } from '@relay/contract';
import type { AuditSource } from '../lib/audit-source.js';
import type { Logger } from '../observability/logger.js';
import type { SandboxLiveService } from '../services/sandbox-live-service.js';
import type { SandboxService, SimulationEvent } from '../services/sandbox-service.js';
import type { Result } from '../services/result.js';
import { SUCCESS_STATUS, toErrorResult, type HttpResult } from './http-result.js';

// The routes describe the cap; they may import controllers only.
export { LIVE_MAX_CALLS } from '../services/sandbox-live-service.js';

export interface SandboxController {
  simulate(req: SimulateRequest, log: Logger): Promise<HttpResult<string | ErrorBody>>;
}

export interface SandboxLiveController {
  simulate(
    workspaceId: string,
    req: SimulateRequest,
    source: AuditSource,
    log: Logger,
  ): Promise<HttpResult<string | ErrorBody>>;
}

function ndjson(res: Result<readonly SimulationEvent[]>): HttpResult<string | ErrorBody> {
  if (!res.ok) return toErrorResult(res.error);
  return {
    status: SUCCESS_STATUS.simulate,
    body: res.value.map((e) => `${JSON.stringify(e)}\n`).join(''),
    headers: {
      'content-type': 'application/x-ndjson; charset=utf-8',
      'cache-control': 'no-store',
    },
  };
}

export function createSandboxController(service: SandboxService): SandboxController {
  return {
    async simulate(req, log) {
      return ndjson(await service.simulate(req, log));
    },
  };
}

export function createSandboxLiveController(service: SandboxLiveService): SandboxLiveController {
  return {
    async simulate(workspaceId, req, source, log) {
      return ndjson(await service.simulate(workspaceId, req, source, log));
    },
  };
}
