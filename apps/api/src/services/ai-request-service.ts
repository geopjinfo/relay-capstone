import { z } from 'zod';
import { AiRequestEntry, AiRequestList } from '@relay/contract';
import type { GatewayAdmin } from '../adapters/gateway-admin-client.js';
import type { Logger } from '../observability/logger.js';
import { fail, ok, type Result } from './result.js';

export interface AiRequestService {
  /** One page of the gateway's request log (REQ-419); the params go to the gateway as they are. */
  list(params: Readonly<Record<string, string>>): Promise<Result<AiRequestList>>;
}

// A gateway from before REQ-529 (or REQ-570, for replayed) sends rows without these; they read as
// not recorded, so the api can ship before or after the gateway (D-1172). Anything else in a row
// is still refused.
const { cache, route_reason, attempts, charged_micros, charge_status, replayed } =
  AiRequestEntry.shape;
const GatewayPage = z.strictObject({
  requests: z.array(
    AiRequestEntry.extend({
      cache: cache.default(null),
      route_reason: route_reason.default(null),
      attempts: attempts.default(null),
      charged_micros: charged_micros.default(null),
      charge_status: charge_status.default(null),
      replayed: replayed.default(null),
    }),
  ),
  next_cursor: AiRequestList.shape.next_cursor,
});

// The same words as any other internal error, so the reply doesn't say which service failed.
const UNAVAILABLE = 'Internal error';

export function createAiRequestService(deps: {
  readonly gateway: GatewayAdmin;
  readonly logger: Logger;
}): AiRequestService {
  return {
    async list(params) {
      const answer = await deps.gateway.listRequests(params);
      if (answer.kind === 'refused') return fail('invalid_request', answer.message);
      // A list call never asks the client for a lookup, so `missing` can't come back; treat it as a
      // broken gateway if it ever does.
      if (answer.kind === 'missing') {
        deps.logger.warn({ reason: 'status_404' }, 'ai gateway request log unavailable');
        return fail('internal_error', UNAVAILABLE);
      }
      if (answer.kind === 'unavailable') {
        deps.logger.warn({ reason: answer.reason }, 'ai gateway request log unavailable');
        return fail('internal_error', UNAVAILABLE);
      }
      // The gateway is a separate service; a row we can't vouch for never reaches the caller.
      const page = GatewayPage.safeParse(answer.body);
      if (!page.success) {
        deps.logger.warn(
          { reason: 'unexpected_shape', path: page.error.issues[0]?.path.join('.') ?? '' },
          'ai gateway request log unavailable',
        );
        return fail('internal_error', UNAVAILABLE);
      }
      return ok(page.data);
    },
  };
}
