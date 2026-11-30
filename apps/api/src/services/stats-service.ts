import type { RunStats, StatsBucket, StatsRepository, UnitOfWork } from '@relay/db';
import { fail, ok, type Result } from './result.js';

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;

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
      const from = req.from ?? new Date(Date.parse(to) - DAY_MS).toISOString();
      const span = Date.parse(to) - Date.parse(from);
      // Millisecond precision is enough here: a window this short holds nothing worth a chart.
      if (!(span > 0)) return Promise.resolve(fail('invalid_request', 'from must be before to'));
      if (span > deps.maxWindowDays * DAY_MS)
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
