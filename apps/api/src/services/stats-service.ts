import type {
  AiSpend,
  AiSpendBreakdown,
  FailureGroup,
  RunStats,
  StatsBucket,
  StatsRepository,
  UnitOfWork,
  WorkflowRunStats,
} from '@relay/db';
import { fail, ok, type Result } from './result.js';

export type { SpendTotals } from '@relay/db';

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

export interface WorkflowStatsRequest {
  readonly from?: string;
  readonly to?: string;
  readonly workflowId?: string;
  /** Each row's runs per hour (REQ-250); the window is then at most HOURLY_MAX_HOURS. */
  readonly hourly?: boolean;
}

/** Two days of hours: enough for the workflows list's 24 h bars, small per row. */
export const HOURLY_MAX_HOURS = 48;

export interface WorkflowStatsView {
  readonly from: string;
  readonly to: string;
  readonly workflows: readonly WorkflowRunStats[];
}

export interface FailureStatsView {
  readonly from: string;
  readonly to: string;
  readonly groups: readonly FailureGroup[];
}

export interface AiSpendRequest extends WorkflowStatsRequest {
  readonly runId?: string;
}

export interface AiSpendView {
  readonly from: string;
  readonly to: string;
  readonly spend: AiSpend;
}

export interface AiSpendBreakdownView {
  readonly from: string;
  readonly to: string;
  readonly breakdown: AiSpendBreakdown;
}

export interface StatsService {
  get(req: StatsRequest): Promise<Result<StatsView>>;
  /** Per workflow, over the same capped window (REQ-250). */
  byWorkflow(req: WorkflowStatsRequest): Promise<Result<WorkflowStatsView>>;
  /** Failed runs by error code over the same capped window: the dead-letter view (REQ-238). */
  failures(req: WorkflowStatsRequest): Promise<Result<FailureStatsView>>;
  /** AI spend from the cost ledger over the same capped window (REQ-281). */
  aiSpend(req: AiSpendRequest): Promise<Result<AiSpendView>>;
  /** The same spend by model, by step and by UTC day (REQ-418). */
  aiSpendBreakdown(req: AiSpendRequest): Promise<Result<AiSpendBreakdownView>>;
}

export function createStatsService(deps: {
  readonly uow: UnitOfWork<{ readonly stats: StatsRepository }>;
  readonly maxWindowDays: number;
  readonly now?: () => Date;
}): StatsService {
  const now = deps.now ?? (() => new Date());
  /** The window as sent or defaulted, or why it's refused. */
  const windowOf = (req: {
    readonly from?: string;
    readonly to?: string;
  }): Result<{ from: string; to: string }> => {
    const to = req.to ?? now().toISOString();
    const from = req.from ?? dayBefore(to);
    // Compared in microseconds, the precision the bounds carry.
    const span = micros(to) - micros(from);
    if (span <= 0n) return fail('invalid_request', 'from must be before to');
    if (span > BigInt(deps.maxWindowDays) * DAY_US)
      return fail('invalid_request', `the window is at most ${String(deps.maxWindowDays)} days`);
    return ok({ from, to });
  };
  return {
    get(req) {
      const w = windowOf(req);
      if (!w.ok) return Promise.resolve({ ok: false, error: w.error });
      const { from, to } = w.value;
      return deps.uow.transaction(async (repos) =>
        ok({
          from,
          to,
          bucket: req.bucket,
          stats: await repos.stats.runStats({ from, to, bucket: req.bucket }),
        }),
      );
    },
    byWorkflow(req) {
      const w = windowOf(req);
      if (!w.ok) return Promise.resolve({ ok: false, error: w.error });
      const { from, to } = w.value;
      if (
        req.hourly === true &&
        micros(to) - micros(from) > BigInt(HOURLY_MAX_HOURS) * (DAY_US / 24n)
      )
        return Promise.resolve(
          fail(
            'invalid_request',
            `with hourly the window is at most ${String(HOURLY_MAX_HOURS)} hours`,
          ),
        );
      return deps.uow.transaction(async (repos) =>
        ok({
          from,
          to,
          workflows: await repos.stats.workflowStats({
            from,
            to,
            ...(req.workflowId === undefined ? {} : { workflowId: req.workflowId }),
            ...(req.hourly === true ? { hourly: true } : {}),
          }),
        }),
      );
    },
    failures(req) {
      const w = windowOf(req);
      if (!w.ok) return Promise.resolve({ ok: false, error: w.error });
      const { from, to } = w.value;
      return deps.uow.transaction(async (repos) =>
        ok({
          from,
          to,
          groups: await repos.stats.failureGroups({
            from,
            to,
            ...(req.workflowId === undefined ? {} : { workflowId: req.workflowId }),
          }),
        }),
      );
    },
    aiSpend(req) {
      const w = windowOf(req);
      if (!w.ok) return Promise.resolve({ ok: false, error: w.error });
      const { from, to } = w.value;
      return deps.uow.transaction(async (repos) =>
        ok({
          from,
          to,
          spend: await repos.stats.aiSpend({
            from,
            to,
            ...(req.workflowId === undefined ? {} : { workflowId: req.workflowId }),
            ...(req.runId === undefined ? {} : { runId: req.runId }),
          }),
        }),
      );
    },
    aiSpendBreakdown(req) {
      const w = windowOf(req);
      if (!w.ok) return Promise.resolve({ ok: false, error: w.error });
      const { from, to } = w.value;
      return deps.uow.transaction(async (repos) =>
        ok({
          from,
          to,
          breakdown: await repos.stats.aiSpendBreakdown({
            from,
            to,
            ...(req.workflowId === undefined ? {} : { workflowId: req.workflowId }),
            ...(req.runId === undefined ? {} : { runId: req.runId }),
          }),
        }),
      );
    },
  };
}
