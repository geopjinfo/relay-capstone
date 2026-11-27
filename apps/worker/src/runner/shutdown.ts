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
 * On the first SIGTERM or SIGINT, drains and closes, then exits 0 (SAD 13.1.4). A failed drain
 * still closes and exits 1. Exiting explicitly means a stray handle (a keep-alive socket, a
 * timer) can't hold the process past Docker's grace period. A second signal exits 1 at once.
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
    void (async () => {
      let code = 0;
      try {
        await target.stop();
      } catch (err) {
        log.error({ err }, 'drain failed');
        code = 1;
      }
      try {
        await target.close();
      } catch (err) {
        log.error({ err }, 'close failed');
        code = 1;
      }
      log.info({ exit_code: code }, 'worker exiting');
      host.setExitCode(code);
      host.exitNow(code);
    })();
  };
  host.onSignal('SIGTERM', handle);
  host.onSignal('SIGINT', handle);
}
