import { setTimeout as sleep } from 'node:timers/promises';
import type { Lease } from '@relay/engine';
import { LeaseLostError } from '@relay/engine';
import type { Logger } from '../observability/logger.js';
import type { LeaseService } from '../services/lease-service.js';
import { startHeartbeat } from './heartbeat.js';
import type { RunHandler } from './run-handler.js';

export interface PollLoopSettings {
  readonly pollMs: number;
  readonly concurrency: number;
  /** Longest wait between claims after repeated claim errors. */
  readonly maxBackoffMs?: number;
}

export interface PollLoopDeps {
  readonly leases: LeaseService;
  readonly runHandler: RunHandler;
  readonly logger: Logger;
}

export interface PollLoop {
  /** How many runs this worker holds right now. */
  active(): number;
  /** Stops claiming, aborts every held run and waits for their handlers to settle. */
  stop(): Promise<void>;
}

const DEFAULT_MAX_BACKOFF_MS = 5_000;

/** Pulls due runs while it has a free slot; idle, it waits `pollMs` between claims. */
export function startPollLoop(settings: PollLoopSettings, deps: PollLoopDeps): PollLoop {
  const { leases, runHandler, logger } = deps;
  const stopping = new AbortController();
  // A function, not a property read: the flag changes while the loop awaits.
  const isStopping = (): boolean => stopping.signal.aborted;
  const held = new Map<string, { controller: AbortController; done: Promise<void> }>();
  let wake = new AbortController();
  let claimErrors = 0;

  async function runOne(lease: Lease, controller: AbortController): Promise<void> {
    const log = logger.child({ run_id: lease.runId, lease_version: lease.leaseVersion });
    log.info({ reclaimed: lease.reclaimed }, 'run claimed');
    const heartbeat = startHeartbeat(lease, leases.settings.heartbeatMs, {
      beat: (l) => leases.heartbeat(l),
      onLost: (err) => {
        log.warn({ err }, 'lease lost');
        controller.abort(err);
      },
      log,
    });
    try {
      await runHandler(lease, { signal: controller.signal, log, exclusive: heartbeat.exclusive });
    } catch (err) {
      if (err instanceof LeaseLostError) {
        log.warn({ err }, 'lease lost');
      } else {
        // TODO(REQ-072): release with backoff and record jobs.last_error (T-WRK-11). Until
        // then the lease lapses and the run is reclaimed.
        log.error({ err }, 'run handler failed');
      }
    } finally {
      controller.abort();
      await heartbeat.stop();
    }
  }

  function track(lease: Lease): void {
    // Keyed by version too: this worker can reclaim its own lapsed run while the old handler
    // is still unwinding, and that handler's exit must not free the new claim's slot.
    const key = `${lease.runId}:${String(lease.leaseVersion)}`;
    const controller = new AbortController();
    const done = runOne(lease, controller).finally(() => {
      held.delete(key);
      wake.abort();
    });
    held.set(key, { controller, done });
  }

  async function idle(ms: number): Promise<void> {
    wake = new AbortController();
    await sleep(ms, undefined, { signal: AbortSignal.any([wake.signal, stopping.signal]) }).catch(
      (err: unknown) => {
        if (!(err instanceof Error && err.name === 'AbortError')) throw err;
      },
    );
  }

  const loop = (async () => {
    while (!isStopping()) {
      if (held.size >= settings.concurrency) {
        await idle(settings.pollMs);
        continue;
      }
      let lease: Lease | null;
      try {
        lease = await leases.claim();
        claimErrors = 0;
      } catch (err) {
        claimErrors += 1;
        const backoff = Math.min(
          settings.pollMs * 2 ** claimErrors,
          settings.maxBackoffMs ?? DEFAULT_MAX_BACKOFF_MS,
        );
        logger.error({ err, backoff_ms: backoff }, 'claim failed');
        await idle(backoff);
        continue;
      }
      if (isStopping() && lease !== null) {
        // Claimed while stopping: hand it straight back so it isn't held past shutdown.
        await leases.release(lease, 0).catch((err: unknown) => {
          logger.warn({ err, run_id: lease.runId }, 'release on stop failed');
        });
        break;
      }
      if (lease === null) await idle(settings.pollMs);
      else track(lease);
    }
  })();

  return {
    active: () => held.size,
    async stop() {
      stopping.abort();
      await loop;
      for (const h of held.values()) h.controller.abort();
      await Promise.all([...held.values()].map((h) => h.done));
    },
  };
}
