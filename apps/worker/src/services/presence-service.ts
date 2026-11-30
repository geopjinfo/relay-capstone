import type { WorkerPresenceRepository } from '@relay/db';
import { CLAIM_PROTOCOL } from '@relay/engine';
import type { Logger } from '../observability/logger.js';

export interface PresenceSettings {
  readonly owner: string;
  /** What this worker declares; the same list its claim filters on (REQ-223b). */
  readonly features: readonly string[];
  readonly intervalMs: number;
}

/** This worker's presence row, kept fresh while it runs (REQ-223b, D-313). */
export interface PresenceService {
  /**
   * Announces now and then on every interval. A failed announce is a warning, not a stop: the
   * next interval tries again, and until then the worker only claims what it declares anyway.
   */
  start(): Promise<void>;
  /** Stops refreshing and removes the row; a failure is logged, the row then goes stale. */
  stop(): Promise<void>;
}

export function createPresenceService(
  repo: WorkerPresenceRepository,
  settings: PresenceSettings,
  log: Logger,
): PresenceService {
  let timer: NodeJS.Timeout | undefined;
  let stopped = false;
  // The announce in flight, so stop() can wait for it: a late upsert would bring the row back.
  let inFlight: Promise<boolean> = Promise.resolve(true);
  const announcement = {
    owner: settings.owner,
    workerVersion: CLAIM_PROTOCOL,
    features: settings.features,
  };
  const announce = async (): Promise<boolean> => {
    try {
      await repo.announce(announcement);
      return true;
    } catch (err) {
      log.warn({ err }, 'worker presence refresh failed');
      return false;
    }
  };
  const refresh = (): Promise<boolean> => {
    if (stopped) return Promise.resolve(false);
    inFlight = inFlight.then(announce);
    return inFlight;
  };

  return {
    async start() {
      timer = setInterval(() => void refresh(), settings.intervalMs);
      timer.unref();
      if (await refresh()) {
        log.info({ features: [...settings.features] }, 'worker presence announced');
      }
    },
    async stop() {
      stopped = true;
      if (timer !== undefined) clearInterval(timer);
      timer = undefined;
      await inFlight;
      try {
        await repo.leave(settings.owner);
      } catch (err) {
        log.warn({ err }, 'worker presence leave failed');
      }
    },
  };
}
