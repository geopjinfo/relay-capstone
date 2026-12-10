import type { Logger } from 'pino';
import { runAsTenant } from './request-tenant.js';

export interface PerWorkspaceLoop {
  start(): void;
  /** Stops the timer and waits for a pass in flight. */
  stop(): Promise<void>;
  /** One pass over every workspace; exported for tests. */
  pass(): Promise<void>;
}

/**
 * Multi mode's background loop (REQ-715): each pass lists the workspaces and runs `run` once per
 * workspace, in turn, with that workspace as the tenant, so no transaction spans two tenants. A
 * failure in one workspace is logged and the pass goes on to the next.
 */
export function perWorkspace(opts: {
  readonly name: string;
  readonly everyMs: number;
  /** The wait before the first pass; defaults to `everyMs`. */
  readonly firstMs?: number;
  readonly workspaces: () => Promise<readonly string[]>;
  readonly run: () => Promise<unknown>;
  readonly log: Logger;
}): PerWorkspaceLoop {
  let timer: NodeJS.Timeout | undefined;
  let inFlight: Promise<void> | undefined;
  let stopped = false;

  async function pass(): Promise<void> {
    let ids: readonly string[];
    try {
      ids = await opts.workspaces();
    } catch (err) {
      opts.log.warn({ err, loop: opts.name }, 'background loop could not list workspaces');
      return;
    }
    for (const workspaceId of ids) {
      if (stopped) return;
      try {
        await runAsTenant({ workspaceId }, opts.run);
      } catch (err) {
        opts.log.warn(
          { err, loop: opts.name, workspace_id: workspaceId },
          'background pass failed',
        );
      }
    }
  }

  function schedule(delayMs: number = opts.everyMs): void {
    if (stopped) return;
    timer = setTimeout(() => {
      inFlight = pass().finally(() => {
        inFlight = undefined;
        schedule();
      });
    }, delayMs);
    timer.unref();
  }

  return {
    start() {
      // A second start would run two timer chains.
      if (timer !== undefined && !stopped) return;
      stopped = false;
      schedule(opts.firstMs ?? opts.everyMs);
    },
    async stop() {
      stopped = true;
      if (timer !== undefined) clearTimeout(timer);
      await inFlight;
    },
    pass,
  };
}
