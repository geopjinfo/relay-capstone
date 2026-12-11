export interface ShutdownSignal {
  readonly signal: AbortSignal;
  readonly abort: () => void;
}

export function createShutdownSignal(): ShutdownSignal {
  const controller = new AbortController();
  return {
    signal: controller.signal,
    abort: () => {
      controller.abort(new Error('the api is shutting down'));
    },
  };
}

/**
 * Aborts once the api has drained its requests and is closing its resources (REQ-073, D-2662), so
 * a call outside any request (a usage-rollup meter event, say) ends with the process instead of
 * holding the pool open until its own timeout. A call a request made has finished by then: the
 * drain waits for it, and a drain that outlasts API_DRAIN_MS exits without aborting anything.
 */
const processSignal = createShutdownSignal();

export const shutdownSignal: AbortSignal = processSignal.signal;

export const abortOutbound: () => void = processSignal.abort;
