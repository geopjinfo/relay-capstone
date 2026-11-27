import type { Logger } from '../observability/logger.js';

export interface ShutdownTarget {
  /** Drains the worker (REQ-066). */
  stop(): Promise<void>;
  /** Closes what main.ts opened, such as the pg pool, after the drain. */
  close(): Promise<void>;
}

/** The slice of `process` shutdown needs; injectable so tests send signals without exiting. */
export interface SignalHost {
  onSignal(signal: 'SIGTERM' | 'SIGINT', fn: (signal: NodeJS.Signals) => void): void;
  exitNow(code: number): void;
  setExitCode(code: number): void;
}

const processHost: SignalHost = {
  onSignal: (signal, fn) => {
    process.on(signal, fn);
  },
  exitNow: (code) => process.exit(code),
  setExitCode: (code) => {
    process.exitCode = code;
  },
};

/**
 * On the first SIGTERM or SIGINT, drains and closes, then lets the process exit 0 (SAD 13.1.4).
 * A second signal exits 1 at once, for an operator who won't wait for the drain.
 */
export function onShutdownSignals(
  target: ShutdownTarget,
  log: Logger,
  host: SignalHost = processHost,
): void {
  let draining = false;
  const handle = (signal: NodeJS.Signals): void => {
    if (draining) {
      log.warn({ signal }, 'second shutdown signal, exiting now');
      host.exitNow(1);
      return;
    }
    draining = true;
    log.info({ signal }, 'shutdown signal, draining');
    void target
      .stop()
      .then(() => target.close())
      .then(
        () => {
          host.setExitCode(0);
        },
        (err: unknown) => {
          log.error({ err }, 'shutdown failed');
          host.setExitCode(1);
        },
      );
  };
  host.onSignal('SIGTERM', handle);
  host.onSignal('SIGINT', handle);
}
