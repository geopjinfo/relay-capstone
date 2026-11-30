import type { ErrorBody, TriggerResponse } from '@relay/contract';
import type { Logger } from '../observability/logger.js';
import type { QueuedRun, TriggerService } from '../services/trigger-service.js';
import type { Result } from '../services/result.js';
import { SUCCESS_STATUS, toErrorResult, type HttpResult } from './http-result.js';

type Res = Promise<HttpResult<TriggerResponse | ErrorBody>>;

export interface TriggerController {
  manual(
    workflowId: string,
    input: Readonly<Record<string, unknown>>,
    log: Logger,
    startedByUserId?: string,
  ): Res;
  webhook(
    workflowId: string,
    secret: string | undefined,
    body: Readonly<Record<string, unknown>>,
    log: Logger,
  ): Res;
}

function toResponse(res: Result<QueuedRun>): HttpResult<TriggerResponse | ErrorBody> {
  return res.ok
    ? { status: SUCCESS_STATUS.trigger, body: { run_id: res.value.runId, status: 'queued' } }
    : toErrorResult(res.error);
}

export function createTriggerController(service: TriggerService): TriggerController {
  return {
    manual: async (workflowId, input, log, startedByUserId) =>
      toResponse(await service.manual(workflowId, input, log, startedByUserId)),
    webhook: async (workflowId, secret, body, log) =>
      toResponse(await service.webhook(workflowId, secret, body, log)),
  };
}
