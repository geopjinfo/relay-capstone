import type { UsageDrift, UsageRepository } from '@relay/db';
import type { Logger } from '../observability/logger.js';

export interface UsageRollupJobOptions {
  /** Unscoped: the counters span every workspace of an org (REQ-751). */
  readonly usage: UsageRepository;
  readonly everyMs: number;
  readonly log: Logger;
  readonly now?: () => Date;
}

export interface UsageRecountResult {
  /** Org meters whose source rows show more usage than the stored counter: a rollup bug. */
  readonly missed: number;
  /** Org meters stored above the source rows, as after retention deleted counted runs. */
  readonly removedAtSource: number;
}

export interface UsageRollupJob {
  pass(): Promise<UsageRecountResult>;
  /** One pass with its failure logged, as the timer runs it. */
  tick(): Promise<void>;
  start(): void;
  stop(): Promise<void>;
}

const DAY_MS = 86_400_000;
const utcDay = (d: Date): string => d.toISOString().slice(0, 10);

/**
 * Rolls each org's runs, steps and AI spend into daily counters (REQ-751, D-2072): yesterday,
 * so a day closes once it has ended an hour ago, and today, so the usage page is current. Then
 * the recount check compares yesterday's counters with its source rows.
 */
export function createUsageRollupJob(opts: UsageRollupJobOptions): UsageRollupJob {
  const now = opts.now ?? (() => new Date());

  async function pass(): Promise<UsageRecountResult> {
    const t = now();
    const yesterday = utcDay(new Date(t.getTime() - DAY_MS));
    await opts.usage.rollupDay(yesterday);
    await opts.usage.rollupDay(utcDay(t));
    const drift = await opts.usage.recountDay(yesterday);
    const missed: UsageDrift[] = drift.filter((d) => d.recounted > d.stored);
    if (missed.length > 0)
      opts.log.error({ day: yesterday, drift: missed }, 'usage counters below their source rows');
    return { missed: missed.length, removedAtSource: drift.length - missed.length };
  }

  async function tick(): Promise<void> {
    try {
      await pass();
    } catch (err) {
      opts.log.warn({ err }, 'usage rollup failed');
    }
  }

  let running = false;
  let timer: NodeJS.Timeout | undefined;
  let inFlight: Promise<void> = Promise.resolve();
  function schedule(): void {
    if (!running) return;
    timer = setTimeout(() => {
      inFlight = tick().then(schedule);
    }, opts.everyMs);
  }

  return {
    pass,
    tick,
    start() {
      if (running) return;
      running = true;
      schedule();
    },
    async stop() {
      running = false;
      clearTimeout(timer);
      await inFlight;
    },
  };
}
