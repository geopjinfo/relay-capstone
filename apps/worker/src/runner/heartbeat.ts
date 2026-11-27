import type { Lease } from '@relay/engine';
import { LeaseLostError } from '@relay/engine';
import type { Logger } from '../observability/logger.js';

export interface ExclusiveOptions<T> {
  /**
   * The checkpoint ends the lease: once it succeeds, no queued beat may run. A predicate decides
   * from the result, for a checkpoint that only sometimes ends it (a cancel read at the fence).
   */
  readonly final?: boolean | ((result: T) => boolean);
}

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

/** Renews the lease every `intervalMs` until stopped or the lease is lost (SAD 10). */
export function startHeartbeat(lease: Lease, intervalMs: number, deps: HeartbeatDeps): Heartbeat {
  let stopped = false;
  let timer: NodeJS.Timeout | undefined;
  // One chain: beats and exclusive sections run one after another, never at once.
  let chain: Promise<unknown> = Promise.resolve();

  const enqueue = <T>(fn: () => Promise<T>): Promise<T> => {
    const next = chain.then(fn, fn);
    chain = next.catch(() => undefined);
    return next;
  };

  const tick = (): void => {
    timer = undefined;
    if (stopped) return;
    void enqueue(async () => {
      if (stopped) return;
      try {
        await deps.beat(lease);
      } catch (err) {
        if (err instanceof LeaseLostError) {
          stopped = true;
          deps.onLost(err);
          return;
        }
        // A database blip: keep trying. If it lasts, the lease lapses and the next leased
        // write fails, which is the same path as a stall.
        deps.log.warn({ err }, 'heartbeat failed');
      }
    }).finally(schedule);
  };

  function schedule(): void {
    if (!stopped && timer === undefined) timer = setTimeout(tick, intervalMs);
  }
  schedule();

  return {
    exclusive: (fn, options) =>
      enqueue(async () => {
        const result = await fn();
        // Set inside the chain, so a beat queued behind this sees it and skips.
        const final = options?.final;
        if (final === true || (typeof final === 'function' && final(result))) stopped = true;
        return result;
      }),
    async stop() {
      stopped = true;
      if (timer !== undefined) clearTimeout(timer);
      timer = undefined;
      await chain;
    },
  };
}
