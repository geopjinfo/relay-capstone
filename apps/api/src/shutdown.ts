import type { Logger } from './observability/logger.js';
import type { DrainState } from './services/readiness-service.js';

export interface ShutdownDeps {
  readonly state: DrainState;
  readonly drainMs: number;
  readonly logger: Logger;
  /** Stops accepting connections and waits for in-flight requests (fastify.close()). */
  readonly closeServer: () => Promise<void>;
  /** Aborts the outbound calls outside any request, once the server has drained. */
  readonly cancelOutbound: () => void;
  /** The pool, then the OTel SDK once it exists, in that order. */
  readonly closeResources: readonly (() => Promise<void>)[];
  readonly exit: (code: number) => void;
}

/**
 * The SIGTERM handler (REQ-073). The draining flag goes up first, so /ready says 503 before the
 * listener closes; a drain that outlasts `drainMs`, a failed close or a second signal exit 1.
 */
export function createShutdown(deps: ShutdownDeps): (signal: string) => Promise<void> {
  return async (signal) => {
    if (deps.state.draining) {
      deps.logger.warn({ signal }, 'second signal during drain, exiting now');
      deps.exit(1);
      return;
    }
    deps.state.draining = true;
    deps.logger.info({ signal, drain_ms: deps.drainMs }, 'draining');
    const deadline = setTimeout(() => {
      deps.logger.error({ drain_ms: deps.drainMs }, 'drain deadline passed, exiting');
      deps.exit(1);
    }, deps.drainMs);
    deadline.unref();
    let failed = false;
    try {
      await deps.closeServer();
    } catch (err) {
      clearTimeout(deadline);
      deps.logger.error({ err }, 'shutdown failed');
      deps.exit(1);
      return;
    }
    // In-flight requests have drained; what still calls out belongs to a background job.
    deps.cancelOutbound();
    // Each one, in order, even after a failure: a pool that throws must not lose the spans.
    for (const close of deps.closeResources) {
      try {
        await close();
      } catch (err) {
        failed = true;
        deps.logger.error({ err }, 'closing a resource failed');
      }
    }
    clearTimeout(deadline);
    if (failed) {
      deps.exit(1);
      return;
    }
    deps.logger.info('stopped');
    deps.exit(0);
  };
}
