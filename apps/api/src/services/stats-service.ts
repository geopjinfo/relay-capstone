import type { RunStats, StatsBucket, StatsRepository, UnitOfWork } from '@relay/db';
import { fail, ok, type Result } from './result.js';

const DAY_MS = 86_400_000;
const DAY_US = 86_400_000_000n;

/** Microseconds since the epoch; the contract has already checked the format (D-305). */
function micros(t: string): bigint {
  const frac = /\.(\d{1,6})Z$/.exec(t)?.[1] ?? '';
  return BigInt(Math.floor(Date.parse(t) / 1000)) * 1_000_000n + BigInt(frac.padEnd(6, '0'));
}

/** A day before `to`, keeping its sub-millisecond digits. */
function dayBefore(to: string): string {
  const frac = /\.\d{1,6}Z$/.exec(to)?.[0] ?? 'Z';
  const whole = new Date(Math.floor(Date.parse(to) / 1000) * 1000 - DAY_MS).toISOString();
  return whole.slice(0, 19) + frac;
}

export interface StatsRequest {
  readonly from?: string;
  readonly to?: string;
  readonly bucket: StatsBucket;
}

/** The window as resolved, beside its numbers. */
export interface StatsView {
  readonly from: string;
  readonly to: string;
  readonly bucket: StatsBucket;
  readonly stats: RunStats;
}

export interface StatsService {
  get(req: StatsRequest): Promise<Result<StatsView>>;
}

export function createStatsService(deps: {
  readonly uow: UnitOfWork<{ readonly stats: StatsRepository }>;
  readonly maxWindowDays: number;
  readonly now?: () => Date;
}): StatsService {
  const now = deps.now ?? (() => new Date());
  return {
    get(req) {
      const to = req.to ?? now().toISOString();
      const from = req.from ?? dayBefore(to);
      // Compared in microseconds, the precision the bounds carry.
      const span = micros(to) - micros(from);
      if (span <= 0n) return Promise.resolve(fail('invalid_request', 'from must be before to'));
      if (span > BigInt(deps.maxWindowDays) * DAY_US)
        return Promise.resolve(
          fail('invalid_request', `the window is at most ${String(deps.maxWindowDays)} days`),
        );
      return deps.uow.transaction(async (repos) =>
        ok({
          from,
          to,
          bucket: req.bucket,
          stats: await repos.stats.runStats({ from, to, bucket: req.bucket }),
        }),
      );
    },
  };
}
