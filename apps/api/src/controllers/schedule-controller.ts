import type { ErrorBody, Schedule } from '@relay/contract';
import type { AuditSource } from '../lib/audit-source.js';
import type { Logger } from '../observability/logger.js';
import type { ScheduleService, ScheduleView } from '../services/schedule-service.js';
import type { Result } from '../services/result.js';
import { SUCCESS_STATUS, toErrorResult, type HttpResult } from './http-result.js';

type Res = Promise<HttpResult<Schedule | ErrorBody>>;

/** A workflow's schedule, and pause and resume (REQ-233). */
export interface ScheduleController {
  get(workflowId: string): Res;
  pause(workflowId: string, log: Logger, source: AuditSource): Res;
  resume(workflowId: string, log: Logger, source: AuditSource): Res;
}

function toSchedule(v: ScheduleView): Schedule {
  return {
    workflow_id: v.workflowId,
    cron: v.cron,
    timezone: v.timezone,
    overlap: v.overlap,
    catch_up: v.catchUp,
    paused: v.paused,
    next_fire_at: v.nextFireAt?.toISOString() ?? null,
    last_fired_at: v.lastFiredAt?.toISOString() ?? null,
  };
}

const answer = (status: number, res: Result<ScheduleView>): HttpResult<Schedule | ErrorBody> =>
  res.ok ? { status, body: toSchedule(res.value) } : toErrorResult(res.error);

export function createScheduleController(service: ScheduleService): ScheduleController {
  return {
    get: async (id) => answer(SUCCESS_STATUS.getSchedule, await service.get(id)),
    pause: async (id, log, source) =>
      answer(SUCCESS_STATUS.pauseSchedule, await service.pause(id, log, source)),
    resume: async (id, log, source) =>
      answer(SUCCESS_STATUS.resumeSchedule, await service.resume(id, log, source)),
  };
}
