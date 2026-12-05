import type {
  CompleteWaitpointRequest,
  ErrorBody,
  WaitEventRequest,
  WaitEventResponse,
  Waitpoint,
} from '@relay/contract';
import type { AuditSource } from '../lib/audit-source.js';
import type { Logger } from '../observability/logger.js';
import type { WaitpointService, WaitpointView } from '../services/waitpoint-service.js';
import { SUCCESS_STATUS, toErrorResult, type HttpResult } from './http-result.js';

type Res<T> = Promise<HttpResult<T | ErrorBody>>;

export interface WaitpointController {
  deliver(body: WaitEventRequest, log: Logger, source: AuditSource): Res<WaitEventResponse>;
  complete(
    id: string,
    body: CompleteWaitpointRequest,
    log: Logger,
    source: AuditSource,
  ): Res<Waitpoint>;
}

/** The payload stays out of the reply: the caller sent it, and the trace shows it on the step. */
export function toWaitpoint(w: WaitpointView): Waitpoint {
  return {
    id: w.id,
    run_id: w.runId,
    node_id: w.nodeId,
    step_seq: w.stepSeq,
    event: w.event,
    key: w.key,
    status: w.status,
    deadline_at: w.deadlineAt.toISOString(),
    settled_at: w.settledAt === null ? null : w.settledAt.toISOString(),
    created_at: w.createdAt.toISOString(),
  };
}

export function createWaitpointController(service: WaitpointService): WaitpointController {
  return {
    async deliver(body, log, source) {
      const res = await service.deliver(
        { name: body.name, key: body.key, payload: body.payload ?? null },
        log,
        source,
      );
      return res.ok
        ? {
            status: SUCCESS_STATUS.deliverWaitEvent,
            body: {
              delivered: res.value.delivered.map((w) => ({ waitpoint_id: w.id, run_id: w.runId })),
              truncated: res.value.truncated,
            },
          }
        : toErrorResult(res.error);
    },
    async complete(id, body, log, source) {
      const res = await service.complete(id, body?.payload ?? null, log, source);
      return res.ok
        ? { status: SUCCESS_STATUS.completeWaitpoint, body: toWaitpoint(res.value) }
        : toErrorResult(res.error);
    },
  };
}
