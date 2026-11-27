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
  // One ping in flight at a time, shared by every caller, so a burst of probes against a slow
  // database holds one pool connection, not one each.
  let inFlight: Promise<PingOutcome> | null = null;
  const ping = (): Promise<PingOutcome> => {
    inFlight ??= deps.ping().finally(() => {
      inFlight = null;
    });
    return inFlight;
  };
  return {
    async check(log) {
      if (deps.state.draining) return fail('draining', 'The api is shutting down');
      const res = await ping();
      if (res.ok) return ok('ready');
      log.warn(res.reason === 'error' ? { err: res.cause } : { reason: res.reason }, 'not ready');
      return fail('database_unavailable', 'The database is unavailable');
    },
  };
}
