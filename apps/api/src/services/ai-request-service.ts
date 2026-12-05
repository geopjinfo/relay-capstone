import { AiRequestList } from '@relay/contract';
import type { GatewayAdmin } from '../lib/gateway-admin-client.js';
import type { Logger } from '../observability/logger.js';
import { fail, ok, type Result } from './result.js';

export interface AiRequestService {
  /** One page of the gateway's request log (REQ-419); the params go to the gateway as they are. */
  list(params: Readonly<Record<string, string>>): Promise<Result<AiRequestList>>;
}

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
      const page = AiRequestList.safeParse(answer.body);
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
