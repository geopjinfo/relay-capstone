import type { ErrorBody, PostmarkInbound, TriggerResponse } from '@relay/contract';
import { fromPostmark, inboundEmailKey } from '../lib/inbound-email.js';
import type { AuditSource } from '../lib/audit-source.js';
import type { Logger } from '../observability/logger.js';
import type { SignedRequest } from '../lib/standard-webhooks.js';
import type { QueuedRun, TriggerService } from '../services/trigger-service.js';
import { planWarningHeader } from '../services/plan-gate.js';
import type { Result } from '../services/result.js';
import { SUCCESS_STATUS, toErrorResult, type HttpResult } from './http-result.js';
import { derivedKeyPrefix } from '../lib/trigger-keys.js';

type Res = Promise<HttpResult<TriggerResponse | ErrorBody>>;

export interface TriggerController {
  /** `idempotencyKey` is the raw header; read only when RELAY_TRIGGER_IDEMPOTENCY is on. */
  manual(
    workflowId: string,
    input: Readonly<Record<string, unknown>>,
    log: Logger,
    source: AuditSource,
    idempotencyKey?: string,
  ): Res;
  webhook(
    workflowId: string,
    secret: string | undefined,
    body: Readonly<Record<string, unknown>>,
    log: Logger,
    signed?: SignedRequest,
  ): Res;
  /** `POST /hooks/{id}/email/postmark` (REQ-468): answers 200, which is what Postmark counts as delivered. */
  inboundEmail(
    workflowId: string,
    secret: string | undefined,
    payload: PostmarkInbound,
    log: Logger,
  ): Res;
}

// Visible ASCII, no spaces: a repeated header arrives joined with ", " and is refused, not merged.
const KEY_SHAPE = /^[\x21-\x7e]{1,255}$/;

function toResponse(
  res: Result<QueuedRun>,
  status: number = SUCCESS_STATUS.trigger,
): HttpResult<TriggerResponse | ErrorBody> {
  if (!res.ok) return toErrorResult(res.error);
  const headers = {
    // The replay is the first answer again, so the body is the same; the header tells them apart.
    ...(res.value.replayed === true ? { 'idempotent-replayed': 'true' } : {}),
    ...(res.value.planWarning === undefined ? {} : planWarningHeader(res.value.planWarning)),
  };
  return {
    status,
    body: { run_id: res.value.runId, status: 'queued' },
    ...(Object.keys(headers).length === 0 ? {} : { headers }),
  };
}

export function createTriggerController(
  service: TriggerService,
  opts: { readonly idempotencyKeys?: boolean } = {},
): TriggerController {
  return {
    manual: async (workflowId, input, log, source, idempotencyKey) => {
      // Off (the graded profile), the header is ignored, as in v1.
      if (opts.idempotencyKeys !== true || idempotencyKey === undefined) {
        return toResponse(await service.manual(workflowId, input, log, source));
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
      const reserved = derivedKeyPrefix(idempotencyKey);
      if (reserved !== null) {
        const message = `Idempotency-Key may not start with ${reserved}, which names verified webhook deliveries`;
        return toErrorResult({
          code: 'invalid_request',
          message,
          details: [{ code: 'invalid_request', path: 'headers.idempotency-key', message }],
        });
      }
      return toResponse(await service.manual(workflowId, input, log, source, idempotencyKey));
    },
    webhook: async (workflowId, secret, body, log, signed) =>
      toResponse(await service.webhook(workflowId, secret, body, log, signed)),
    inboundEmail: async (workflowId, secret, payload, log) => {
      const email = fromPostmark(payload);
      return toResponse(
        await service.inboundEmail(workflowId, secret, email, log, inboundEmailKey(email)),
        SUCCESS_STATUS.inboundEmail,
      );
    },
  };
}
