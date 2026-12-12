import type {
  ClientErrorReport,
  ErrorBody,
  FlagsResponse,
  GradedFlagsResponse,
  SystemHealth,
} from '@relay/contract';
import type { Logger } from '../observability/logger.js';
import type { ClientErrorService } from '../services/client-error-service.js';
import type { HealthService } from '../services/health-service.js';
import type { ReadinessService } from '../services/readiness-service.js';
import { SUCCESS_STATUS, toErrorResult, type HttpResult } from './http-result.js';

export interface OpsController {
  /** Whether this api serves production's flags document; the route picks its schema from it. */
  readonly production: boolean;
  ready(log: Logger): Promise<HttpResult<{ status: 'ready' } | ErrorBody>>;
  flags(): HttpResult<FlagsResponse>;
}

/** System health (REQ-375): production only. */
export interface HealthController {
  health(): Promise<HttpResult<SystemHealth | ErrorBody>>;
}

export function createHealthController(service: HealthService): HealthController {
  return {
    async health() {
      const res = await service.check();
      return res.ok ? { status: SUCCESS_STATUS.health, body: res.value } : toErrorResult(res.error);
    },
  };
}

export function createOpsController(
  readiness: ReadinessService,
  flags: GradedFlagsResponse,
  stepCeiling: number,
): OpsController {
  // Graded keeps v1's body; production adds the api's own ceiling (REQ-373, D-2940, D-2952).
  const production = flags.profile === 'production';
  const body: FlagsResponse = production
    ? { profile: flags.profile, flags: flags.flags, step_ceiling: stepCeiling }
    : { profile: flags.profile, flags: flags.flags };
  return {
    production,
    flags() {
      return { status: SUCCESS_STATUS.flags, body };
    },
    async ready(log) {
      const res = await readiness.check(log);
      return res.ok
        ? { status: SUCCESS_STATUS.ready, body: { status: 'ready' } }
        : toErrorResult(res.error);
    },
  };
}

/** Console errors to Sentry (REQ-474): always 204, so the console can't tell whether it is on. */
export interface ClientErrorController {
  report(body: ClientErrorReport, requestId: string): HttpResult<null>;
}

export function createClientErrorController(service: ClientErrorService): ClientErrorController {
  return {
    report(body, requestId) {
      service.report(body, requestId);
      return { status: SUCCESS_STATUS.reportClientError, body: null };
    },
  };
}
