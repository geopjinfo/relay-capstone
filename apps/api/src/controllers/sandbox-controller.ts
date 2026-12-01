import type { ErrorBody, SimulateRequest } from '@relay/contract';
import type { Logger } from '../observability/logger.js';
import type { SandboxService } from '../services/sandbox-service.js';
import { SUCCESS_STATUS, toErrorResult, type HttpResult } from './http-result.js';

export interface SandboxController {
  simulate(req: SimulateRequest, log: Logger): Promise<HttpResult<string | ErrorBody>>;
}

export function createSandboxController(service: SandboxService): SandboxController {
  return {
    async simulate(req, log) {
      const res = await service.simulate(req, log);
      if (!res.ok) return toErrorResult(res.error);
      return {
        status: SUCCESS_STATUS.simulate,
        body: res.value.map((e) => `${JSON.stringify(e)}\n`).join(''),
        headers: {
          'content-type': 'application/x-ndjson; charset=utf-8',
          'cache-control': 'no-store',
        },
      };
    },
  };
}
