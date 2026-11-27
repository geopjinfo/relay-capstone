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

type CheckOutcome = PingOutcome | { readonly ok: false; readonly reason: 'timeout' };

export function createReadinessService(deps: {
  readonly state: DrainState;
  /** Settles when the query does, never earlier. */
  readonly ping: () => Promise<PingOutcome>;
  readonly timeoutMs: number;
}): ReadinessService {
  // One query in flight at a time, held until the query itself settles (not until a caller's
  // deadline), so a slow database costs the probes one pool connection however often they come.
  let inFlight: Promise<PingOutcome> | null = null;
  const query = (): Promise<PingOutcome> => {
    inFlight ??= deps.ping().finally(() => {
      inFlight = null;
    });
    return inFlight;
  };
  const withDeadline = async (): Promise<CheckOutcome> => {
    let timer: NodeJS.Timeout | undefined;
    const timedOut = new Promise<CheckOutcome>((resolve) => {
      timer = setTimeout(() => {
        resolve({ ok: false, reason: 'timeout' });
      }, deps.timeoutMs);
    });
    try {
      return await Promise.race([query(), timedOut]);
    } finally {
      clearTimeout(timer);
    }
  };
  return {
    async check(log) {
      if (deps.state.draining) return fail('draining', 'The api is shutting down');
      const res = await withDeadline();
      if (res.ok) return ok('ready');
      log.warn(res.reason === 'error' ? { err: res.cause } : { reason: res.reason }, 'not ready');
      return fail('database_unavailable', 'The database is unavailable');
    },
  };
}
