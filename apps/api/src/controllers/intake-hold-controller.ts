import type { ErrorBody, IntakeHoldReleased, IntakeHoldState } from '@relay/contract';
import type { AuditSource } from '../lib/audit-source.js';
import type { Logger } from '../observability/logger.js';
import type { HoldInfo, IntakeHoldService } from '../services/intake-hold-service.js';
import { SUCCESS_STATUS, toErrorResult, type HttpResult } from './http-result.js';

/** Intake hold (REQ-385). */
export interface IntakeHoldController {
  get(id: string): Promise<HttpResult<IntakeHoldState | ErrorBody>>;
  place(
    id: string,
    reason: string | undefined,
    source: AuditSource,
    log: Logger,
  ): Promise<HttpResult<IntakeHoldState | ErrorBody>>;
  release(
    id: string,
    source: AuditSource,
    log: Logger,
  ): Promise<HttpResult<IntakeHoldReleased | ErrorBody>>;
}

const toState = (hold: HoldInfo | null, runsHeld: number): IntakeHoldState => ({
  held: hold !== null,
  held_at: hold?.heldAt.toISOString() ?? null,
  held_by: hold?.heldBy ?? null,
  reason: hold?.reason ?? null,
  runs_held: runsHeld,
});

export function createIntakeHoldController(service: IntakeHoldService): IntakeHoldController {
  return {
    async get(id) {
      const res = await service.get(id);
      return res.ok
        ? {
            status: SUCCESS_STATUS.getIntakeHold,
            body: toState(res.value.hold, res.value.runsHeld),
          }
        : toErrorResult(res.error);
    },
    async place(id, reason, source, log) {
      const res = await service.place(id, reason ?? null, source, log);
      return res.ok
        ? {
            status: SUCCESS_STATUS.placeIntakeHold,
            body: toState(res.value.hold, res.value.runsHeld),
          }
        : toErrorResult(res.error);
    },
    async release(id, source, log) {
      const res = await service.release(id, source, log);
      return res.ok
        ? {
            status: SUCCESS_STATUS.releaseIntakeHold,
            body: { held: false, runs_released: res.value },
          }
        : toErrorResult(res.error);
    },
  };
}
