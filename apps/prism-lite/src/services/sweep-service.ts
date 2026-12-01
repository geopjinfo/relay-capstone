import type { GatewayLog } from './ports.js';

export interface SweeperDeps {
  /** Expires up to `limit` dead holds and returns how many it expired. */
  readonly sweep: (limit: number) => Promise<number>;
  readonly everyMs: number;
  readonly batch: number;
  /** Log message for a pass that removed something; the hold sweeper's by default. */
  readonly label?: string;
  readonly log: GatewayLog & { info(fields: Readonly<Record<string, unknown>>, msg: string): void };
}

/**
 * Runs the sweep on a timer until stopped. A full batch sweeps again at once, so a backlog
 * drains without waiting a whole interval; a failed sweep is logged and retried next tick.
 */
export function startSweeper(deps: SweeperDeps): { stop(): Promise<void> } {
  let stopped = false;
  let running: Promise<void> = Promise.resolve();
  let timer: NodeJS.Timeout | undefined;

  async function tick(): Promise<void> {
    try {
      let expired = deps.batch;
      while (!stopped && expired === deps.batch) {
        expired = await deps.sweep(deps.batch);
        if (expired > 0) deps.log.info({ expired }, deps.label ?? 'expired dead holds');
      }
    } catch (err) {
      deps.log.warn({ err }, 'sweep failed');
    }
    schedule();
  }

  function schedule(): void {
    if (stopped) return;
    timer = setTimeout(() => {
      running = tick();
    }, deps.everyMs);
    timer.unref();
  }

  schedule();
  return {
    async stop() {
      stopped = true;
      clearTimeout(timer);
      await running;
    },
  };
}
