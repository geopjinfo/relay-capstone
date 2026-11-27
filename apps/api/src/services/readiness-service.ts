import type { PingOutcome } from '@relay/db';
import type { Logger } from '../observability/logger.js';
import { fail, ok, type Result } from './result.js';

/** Shared with main.ts: set when the drain starts, before fastify.close() (REQ-073). */
export interface DrainState {
  draining: boolean;
}

export interface ReadinessService {
  check(log: Logger): Promise<Result<'ready'>>;
}

export function createReadinessService(deps: {
  readonly state: DrainState;
  readonly ping: () => Promise<PingOutcome>;
}): ReadinessService {
  return {
    async check(log) {
      if (deps.state.draining) return fail('draining', 'The api is shutting down');
      const ping = await deps.ping();
      if (ping.ok) return ok('ready');
      log.warn(
        ping.reason === 'error' ? { err: ping.cause } : { reason: ping.reason },
        'not ready',
      );
      return fail('database_unavailable', 'The database is unavailable');
    },
  };
}
