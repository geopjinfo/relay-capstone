import type { Lease } from '@relay/engine';
import { LeaseLostError } from '@relay/engine';
import type { Logger } from '../observability/logger.js';
import type { ExclusiveOptions } from '../services/run-handler.js';
import { UnscopedWorkerError } from '../tenancy/worker-scope.js';

export interface Heartbeat {
  /**
   * Runs `fn` with no beat in flight and none starting until it settles, so a checkpoint
   * that releases the job is never raced by a beat that would read as a lost lease.
   */
  readonly exclusive: <T>(fn: () => Promise<T>, options?: ExclusiveOptions<T>) => Promise<T>;
  /** Stops beating and waits for a beat in flight. Safe to call twice. */
  stop(): Promise<void>;
}

export interface HeartbeatDeps {
  readonly beat: (lease: Lease) => Promise<void>;
  readonly onLost: (err: LeaseLostError) => void;
  readonly log: Logger;
}

/**
 * Renews the lease every `intervalMs` until stopped or the lease is lost (SAD 10). Beats start
 * on a fixed cadence, not `intervalMs` after the last one ended, and a tick that finds one
 * still queued or running skips: with each beat bounded by the interval (D-1692), a slow beat
 * delays the next attempt by at most one interval.
 */
export function startHeartbeat(lease: Lease, intervalMs: number, deps: HeartbeatDeps): Heartbeat {
  let stopped = false;
  let pending = false;
  // One chain: beats and exclusive sections run one after another, never at once.
  let chain: Promise<unknown> = Promise.resolve();

  const enqueue = <T>(fn: () => Promise<T>): Promise<T> => {
    const next = chain.then(fn, fn);
    chain = next.catch(() => undefined);
    return next;
  };

  const tick = (): void => {
    if (stopped || pending) return;
    pending = true;
    void enqueue(async () => {
      if (stopped) return;
      try {
        await deps.beat(lease);
      } catch (err) {
        if (err instanceof LeaseLostError) {
          stopped = true;
          clearInterval(timer);
          deps.onLost(err);
          return;
        }
        if (err instanceof UnscopedWorkerError) {
          // A bug, not a blip: retrying can't fix it, so say so loudly every beat.
          deps.log.error({ err }, 'heartbeat ran with no workspace scope');
          return;
        }
        // A database blip: keep trying. If it lasts, the lease lapses and the next leased
        // write fails, which is the same path as a stall.
        deps.log.warn({ err }, 'heartbeat failed');
      }
    }).finally(() => {
      pending = false;
    });
  };

  const timer = setInterval(tick, intervalMs);

  return {
    exclusive: (fn, options) =>
      enqueue(async () => {
        const result = await fn();
        // Set inside the chain, so a beat queued behind this sees it and skips.
        const final = options?.final;
        if (final === true || (typeof final === 'function' && final(result))) {
          stopped = true;
          clearInterval(timer);
        }
        return result;
      }),
    async stop() {
      stopped = true;
      clearInterval(timer);
      await chain;
    },
  };
}
