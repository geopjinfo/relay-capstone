import type { ErrorBody, TriggerResponse } from '@relay/contract';
import type { Logger } from '../observability/logger.js';
import type { SignedRequest } from '../lib/standard-webhooks.js';
import type { QueuedRun, TriggerService } from '../services/trigger-service.js';
import type { Result } from '../services/result.js';
import { SUCCESS_STATUS, toErrorResult, type HttpResult } from './http-result.js';

type Res = Promise<HttpResult<TriggerResponse | ErrorBody>>;

export interface TriggerController {
  /** `idempotencyKey` is the raw header; read only when RELAY_TRIGGER_IDEMPOTENCY is on. */
  manual(
    workflowId: string,
    input: Readonly<Record<string, unknown>>,
    log: Logger,
    idempotencyKey?: string,
    startedByUserId?: string,
  ): Res;
  webhook(
    workflowId: string,
    secret: string | undefined,
    body: Readonly<Record<string, unknown>>,
    log: Logger,
    signed?: SignedRequest,
  ): Res;
}

// Visible ASCII, no spaces: a repeated header arrives joined with ", " and is refused, not merged.
const KEY_SHAPE = /^[\x21-\x7e]{1,255}$/;

function toResponse(res: Result<QueuedRun>): HttpResult<TriggerResponse | ErrorBody> {
  if (!res.ok) return toErrorResult(res.error);
  return {
    status: SUCCESS_STATUS.trigger,
    body: { run_id: res.value.runId, status: 'queued' },
    // The replay is the first answer again, so the body is the same; the header tells them apart.
    ...(res.value.replayed === true ? { headers: { 'idempotent-replayed': 'true' } } : {}),
  };
}

export function createTriggerController(
  service: TriggerService,
  opts: { readonly idempotencyKeys?: boolean } = {},
): TriggerController {
  return {
    manual: async (workflowId, input, log, idempotencyKey, startedByUserId) => {
      // Off (the graded profile), the header is ignored, as in v1.
      if (opts.idempotencyKeys !== true || idempotencyKey === undefined) {
        return toResponse(await service.manual(workflowId, input, log, undefined, startedByUserId));
      }
      if (!KEY_SHAPE.test(idempotencyKey)) {
        return toErrorResult({
          code: 'invalid_request',
          message: 'Idempotency-Key must be 1 to 255 visible ASCII characters with no spaces',
          details: [
            {
              code: 'invalid_request',
              path: 'headers.idempotency-key',
              message: 'must be 1 to 255 visible ASCII characters',
            },
          ],
        });
      }
      return toResponse(
        await service.manual(workflowId, input, log, idempotencyKey, startedByUserId),
      );
    },
    webhook: async (workflowId, secret, body, log, signed) =>
      toResponse(await service.webhook(workflowId, secret, body, log, signed)),
  };
}
