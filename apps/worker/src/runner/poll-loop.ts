import { setTimeout as sleep } from 'node:timers/promises';
import {
  DatabaseFailureError,
  equalJitterMs,
  LeaseLostError,
  reclaimBackoffMs,
  type Lease,
  type RetryPolicy,
} from '@relay/engine';
import type { Logger } from '../observability/logger.js';
import type { LeaseService } from '../services/lease-service.js';
import { startHeartbeat } from './heartbeat.js';
import type { RunHandler } from './run-handler.js';

export interface PollLoopSettings {
  readonly pollMs: number;
  readonly concurrency: number;
  /** Longest wait between claims after repeated claim errors. */
  readonly maxBackoffMs?: number;
  /** The step retry policy; a poison release backs off with the same shape (SAD 9g). */
  readonly retry: RetryPolicy;
}

export interface PollLoopDeps {
  readonly leases: LeaseService;
  readonly runHandler: RunHandler;
  readonly logger: Logger;
  /** A number in [0, 1) for the poison-release jitter; injectable for tests. */
  readonly random?: () => number;
}

export interface PollLoop {
  /** How many runs this worker holds right now. */
  active(): number;
  /** Stops claiming, aborts every held run and waits for their handlers to settle. */
  stop(): Promise<void>;
}

const DEFAULT_MAX_BACKOFF_MS = 5_000;
// jobs.last_error and runs.error stay readable, whatever the thrown message holds.
const MAX_ERROR_MESSAGE = 500;

function errorSummary(err: unknown): { type: string; message: string } {
  return err instanceof Error
    ? { type: err.name, message: err.message }
    : { type: typeof err, message: String(err) };
}

/** The `jobs.last_error` text for an unexpected runner error. */
export function poisonMessage(err: unknown): string {
  const text = err instanceof Error ? `${err.name}: ${err.message}` : String(err);
  // A NUL can't be stored in a text column (22021) and would roll the release back.
  return `internal_error: ${text.replaceAll('\u0000', '')}`.slice(0, MAX_ERROR_MESSAGE);
}

/** Pulls due runs while it has a free slot; idle, it waits `pollMs` between claims. */
export function startPollLoop(settings: PollLoopSettings, deps: PollLoopDeps): PollLoop {
  const { leases, runHandler, logger } = deps;
  const random = deps.random ?? Math.random;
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
    let poison: { readonly err: unknown } | null = null;
    try {
      await runHandler(lease, { signal: controller.signal, log, exclusive: heartbeat.exclusive });
    } catch (err) {
      if (err instanceof LeaseLostError) {
        log.warn({ err }, 'lease lost');
      } else if (controller.signal.aborted) {
        // Stop or a lost lease aborted the run first; the error is that abort unwinding.
        log.warn({ err }, 'run handler ended after abort');
      } else if (err instanceof DatabaseFailureError) {
        // Outcome may be unknown: no release, no poison count; the lease lapses (SAD 9b).
        log.error({ err }, 'checkpoint failed on a database error');
      } else {
        poison = { err };
      }
    } finally {
      controller.abort();
      await heartbeat.stop();
    }
    // After the heartbeat stopped, so no beat races the release and reads as a lost lease.
    if (poison !== null) await releasePoisoned(lease, poison.err, log);
  }

  /** The poison-run rule (SAD 9g, REQ-072): one error log, one fenced release with backoff. */
  async function releasePoisoned(lease: Lease, err: unknown, log: Logger): Promise<void> {
    const unit = random();
    try {
      const released = await leases.releasePoisoned(lease, poisonMessage(err), (count) =>
        equalJitterMs(reclaimBackoffMs(count, settings.retry), unit),
      );
      log.error(
        released === null
          ? { err, step_seq: null, released: false }
          : {
              err,
              step_seq: released.stepSeq,
              step_open: released.stepOpen,
              reclaim_count: released.reclaimCount,
              backoff_ms: released.delayMs,
              released: true,
            },
        'run handler failed',
      );
    } catch (releaseErr) {
      // Usually the lease lapses and the next claim counts a reclaim; a COMMIT that landed
      // despite the error already released it. pino serializes only `err`, so flatten this one.
      log.error(
        { err, release_err: errorSummary(releaseErr), step_seq: null, released: false },
        'run handler failed',
      );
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
