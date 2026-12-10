import type { UsageDrift, UsageRepository } from '@relay/db';
import type { MeterReporter } from './meter-report-service.js';
import type { Logger } from '../observability/logger.js';

export interface UsageRollupJobOptions {
  /** Unscoped: the counters span every workspace of an org (REQ-751). */
  readonly usage: UsageRepository;
  readonly everyMs: number;
  readonly log: Logger;
  readonly now?: () => Date;
  /** RELAY_BILLING with Stripe meters (REQ-772): sends the closed days after each rollup. */
  readonly reporter?: MeterReporter;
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
const HOUR_MS = 3_600_000;
/** Days a pass looks back, so an api that was down up to a week still counts and closes them. */
export const USAGE_LOOKBACK_DAYS = 7;
const utcDay = (d: Date): string => d.toISOString().slice(0, 10);

/**
 * Rolls each org's runs, steps and AI spend into daily counters (REQ-751, D-2072): today, so the
 * usage page is current, and the days before it back to the lookback, so each closes once it has
 * ended an hour ago; a closed day costs one lookup. Then the recount check compares the latest
 * closed day's counters with its source rows, so a row still committing can't look missed.
 */
export function createUsageRollupJob(opts: UsageRollupJobOptions): UsageRollupJob {
  const now = opts.now ?? (() => new Date());

  async function pass(): Promise<UsageRecountResult> {
    const t = now().getTime();
    for (let back = USAGE_LOOKBACK_DAYS; back >= 0; back -= 1)
      await opts.usage.rollupDay(utcDay(new Date(t - back * DAY_MS)));
    const closed = utcDay(new Date(t - HOUR_MS - DAY_MS));
    const drift = await opts.usage.recountDay(closed);
    const missed: UsageDrift[] = drift.filter((d) => d.recounted > d.stored);
    if (missed.length > 0)
      opts.log.error({ day: closed, drift: missed }, 'usage counters below their source rows');
    return { missed: missed.length, removedAtSource: drift.length - missed.length };
  }

  async function tick(): Promise<void> {
    try {
      await pass();
    } catch (err) {
      // Error, not warn: while this fails no day closes and the usage page goes stale.
      opts.log.error({ err }, 'usage rollup failed');
    }
    if (opts.reporter === undefined) return;
    try {
      await opts.reporter.pass();
    } catch (err) {
      // A database failure here; Stripe failures are logged per counter and retried.
      opts.log.error({ err }, 'stripe meter reporting failed');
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
