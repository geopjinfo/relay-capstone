import { z } from 'zod';
import { Timestamp } from './common.js';

/** UTC, at most microseconds, no year 0: the run list's bound format (D-305). */
const StatsTime = Timestamp.regex(
  /^(?!0000)\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,6})?Z$/,
  'must be a UTC time with at most microseconds',
);

export const STATS_BUCKETS = ['hour', 'day'] as const;

/** The longest window one request may ask for (REQ-226). */
export const STATS_MAX_WINDOW_DAYS = 31;

/** `GET /stats` query. Defaults: the 24 hours before now, hourly buckets. */
export const StatsQuery = z.strictObject({
  from: StatsTime.optional().describe('Window start, inclusive; default 24 hours before to'),
  to: StatsTime.optional().describe('Window end, exclusive; default now'),
  bucket: z.enum(STATS_BUCKETS).default('hour').describe('Series bucket size; default hour'),
});

const ByStatus = z.strictObject({
  queued: z.int().nonnegative(),
  running: z.int().nonnegative(),
  waiting_approval: z.int().nonnegative(),
  succeeded: z.int().nonnegative(),
  failed: z.int().nonnegative(),
  cancelled: z.int().nonnegative(),
});

const ByTrigger = z.strictObject({ manual: z.int().nonnegative(), webhook: z.int().nonnegative() });

/** The graded overview's numbers for runs created in the window (REQ-226). */
export const GradedStats = z.strictObject({
  from: Timestamp,
  to: Timestamp,
  bucket: z.enum(STATS_BUCKETS),
  runs: z.strictObject({
    total: z.int().nonnegative(),
    by_status: ByStatus,
    by_trigger: ByTrigger,
  }),
  /** succeeded / (succeeded + failed + cancelled); null when none has ended. */
  success_rate: z.number().min(0).max(1).nullable(),
  /** Over runs in the window that started and finished; null when none did. */
  duration_ms: z.strictObject({
    p50: z.int().nonnegative().nullable(),
    p95: z.int().nonnegative().nullable(),
  }),
  ai_tokens_used: z.int().nonnegative(),
  /** Pending right now, whatever the window. */
  approvals_pending: z.int().nonnegative(),
  /** Buckets that hold at least one run, oldest first. */
  series: z.array(z.strictObject({ start: Timestamp, by_status: ByStatus })),
});

export const ProductionStats = GradedStats.extend({
  runs: GradedStats.shape.runs.extend({
    by_trigger: ByTrigger.extend({ on_failure: z.int().nonnegative() }),
  }),
});

/** Shared overview parser for both profiles (REQ-238). */
export const Stats = ProductionStats.extend({
  runs: ProductionStats.shape.runs.extend({
    by_trigger: ProductionStats.shape.runs.shape.by_trigger.partial({ on_failure: true }),
  }),
});

export type GradedStats = z.infer<typeof GradedStats>;
export type ProductionStats = z.infer<typeof ProductionStats>;
export type StatsQuery = z.infer<typeof StatsQuery>;
export type Stats = z.infer<typeof Stats>;

/** `GET /stats/workflows` query (REQ-250). Defaults: the 24 hours before now, every workflow. */
export const WorkflowStatsQuery = z.strictObject({
  from: StatsTime.optional().describe('Window start, inclusive; default 24 hours before to'),
  to: StatsTime.optional().describe('Window end, exclusive; default now'),
  workflowId: z
    .string()
    .min(1)
    .max(512)
    .optional()
    .describe('Only this workflow; default every workflow with a run in the window'),
  hourly: z
    .literal('true')
    .optional()
    .describe("Add each row's runs per hour of the window; the window is then at most 48 hours"),
});

/** `GET /stats/failures` and the AI spend reads take the window only, never `hourly`. */
export const WorkflowWindowQuery = WorkflowStatsQuery.omit({ hourly: true });

/** One workflow's numbers for runs created in the window. */
export const WorkflowStatsRow = z.strictObject({
  workflow_id: z.string(),
  runs: z.strictObject({ total: z.int().positive(), by_status: ByStatus }),
  /** succeeded / (succeeded + failed + cancelled); null when none has ended. */
  success_rate: z.number().min(0).max(1).nullable(),
  /** Over its runs in the window that started and finished; null when none did. */
  duration_ms: z.strictObject({
    p50: z.int().nonnegative().nullable(),
    p95: z.int().nonnegative().nullable(),
  }),
  /** The newest run's created_at in the window. */
  last_run_at: Timestamp,
  hourly: z
    .strictObject({
      total: z.array(z.int().nonnegative()).describe('Runs created in each hour, oldest first'),
      failed: z.array(z.int().nonnegative()).describe('Of those, the ones that failed'),
    })
    .optional()
    .describe('With hourly=true: one entry per started hour of the window, from `from` (REQ-250)'),
});

/** Per-workflow run stats (REQ-250): only workflows with a run in the window, by id. */
export const WorkflowStats = z.strictObject({
  from: Timestamp,
  to: Timestamp,
  workflows: z.array(WorkflowStatsRow),
});

/** `GET /stats/failures` query (REQ-238): the same window as /stats/workflows. */
export const FailureStatsQuery = WorkflowWindowQuery;

/** One error code's failed runs in the window: a dead-letter group (REQ-238). */
export const FailureGroup = z.strictObject({
  error_code: z.string().nullable().describe('error.code; null for a failure that recorded none'),
  runs: z.int().positive(),
  routed: z
    .int()
    .nonnegative()
    .describe("How many started their workflow's on_failure handler; the rest are dead letters"),
  last_failed_at: Timestamp.describe('The newest failure time'),
  workflow_ids: z.array(z.string()).max(10).describe('Up to 10, by id'),
  recent_run_ids: z.array(z.string()).max(10).describe('Up to 10, newest first'),
});

/** Runs that failed in the window, grouped by error code, most runs first (at most 100). */
export const FailureStats = z.strictObject({
  from: Timestamp,
  to: Timestamp,
  groups: z.array(FailureGroup).max(100),
});

/** `GET /stats/ai-spend` query (REQ-281): the same window, optionally one workflow or one run. */
export const AiSpendQuery = WorkflowWindowQuery.extend({
  runId: z
    .string()
    .regex(/^run_[A-Za-z0-9_-]{1,120}$/)
    .optional()
    .describe('Only this run; default every run with spend in the window'),
});

const SpendTotals = {
  calls: z.int().nonnegative().describe('Model calls booked'),
  prompt_tokens: z.int().nonnegative(),
  completion_tokens: z.int().nonnegative(),
  cost_micros: z
    .string()
    .regex(/^\d{1,30}$/)
    .describe('Micro-dollars as digits; unpriced calls add nothing'),
  unpriced_calls: z.int().nonnegative().describe('Calls with no provider cost and no price'),
  cache_hits: z
    .int()
    .nonnegative()
    .describe('Calls the gateway answered from its exact-match cache, at no cost (REQ-422)'),
};

/**
 * AI spend booked in [from, to) (REQ-281): the total, per workflow and per run, from one
 * snapshot, so the workflows sum to the total and a workflow's runs to that workflow while
 * neither list is cut. Each list is the dearest first, at most 100.
 */
export const AiSpend = z.strictObject({
  from: Timestamp,
  to: Timestamp,
  total: z.strictObject(SpendTotals),
  workflows: z.array(z.strictObject({ workflow_id: z.string(), ...SpendTotals })).max(100),
  runs: z
    .array(z.strictObject({ run_id: z.string(), workflow_id: z.string(), ...SpendTotals }))
    .max(100),
});

/**
 * AI spend in [from, to) split another three ways (REQ-418 part three), from one snapshot: by the
 * model that answered, by step (workflow and node), and by UTC day. Each split sums to the total
 * while it isn't cut; models and steps are the dearest first, at most 100, days oldest first.
 */
export const AiSpendBreakdown = z.strictObject({
  from: Timestamp,
  to: Timestamp,
  total: z.strictObject(SpendTotals),
  models: z
    .array(
      z.strictObject({ model: z.string().describe('The model that answered'), ...SpendTotals }),
    )
    .max(100),
  nodes: z
    .array(z.strictObject({ workflow_id: z.string(), node_id: z.string(), ...SpendTotals }))
    .max(100),
  days: z
    .array(
      z.strictObject({
        day: z
          .string()
          .regex(/^\d{4}-\d{2}-\d{2}$/)
          .describe('UTC calendar day; days with no call are left out'),
        ...SpendTotals,
      }),
    )
    .max(32),
});

/** `GET /stats/ai-spend/forecast` query (REQ-429): the forecast as of a past instant, default now. */
export const AiSpendForecastQuery = z.strictObject({
  asOf: StatsTime.optional().describe('Forecast as of this instant, not after now; default now'),
});

const Digits = z.string().regex(/^\d{1,30}$/);

const Forecast = {
  month_to_date_micros: Digits.describe('Booked from the month start through as_of'),
  projected_micros: Digits.nullable().describe(
    'Month-end total at the weekday-aware trailing rate; null with under 7 days of history',
  ),
  low_micros: Digits.nullable().describe('One standard deviation below, never under month to date'),
  high_micros: Digits.nullable().describe('One standard deviation above'),
};

/**
 * This UTC month's AI spend and its month-end projection (REQ-429), for the workspace, each
 * workflow and each answering model (the dearest 100 of each by spend in the read window, plus
 * every workflow with a budget), and when each monthly budget is or will be reached.
 */
export const AiSpendForecast = z.strictObject({
  as_of: Timestamp,
  month_start: z.iso.date(),
  month_end: z.iso.date().describe("The month's last day"),
  history_days: z
    .int()
    .min(0)
    .max(28)
    .describe('Whole UTC days of history the forecast learned from, at most 28'),
  total: z.strictObject(Forecast),
  workflows: z
    .array(z.strictObject({ workflow_id: z.string(), ...Forecast }))
    .describe(
      'The dearest 100 in the read plus any other workflow with a budget, all ordered by projected spend (month to date without a projection), then month to date, then id',
    ),
  models: z
    .array(z.strictObject({ model: z.string().describe('The model that answered'), ...Forecast }))
    .max(100),
  budgets: z.array(
    z.strictObject({
      scope: z.enum(['workspace', 'workflow']),
      workflow_id: z.string().describe("'' for the workspace budget"),
      limit_micros: Digits,
      spent_micros: Digits.describe('Booked this month through as_of'),
      status: z
        .enum(['hit', 'will_hit', 'within', 'not_enough_history'])
        .describe(
          'hit: reached this month; will_hit: projected to be; within: projected not to be',
        ),
      hit_on: z.iso.date().nullable().describe('The UTC day it was or is projected to be reached'),
    }),
  ),
});

export type AiSpendQuery = z.infer<typeof AiSpendQuery>;
export type AiSpendForecastQuery = z.infer<typeof AiSpendForecastQuery>;
export type AiSpendForecast = z.infer<typeof AiSpendForecast>;
export type AiSpend = z.infer<typeof AiSpend>;
export type AiSpendBreakdown = z.infer<typeof AiSpendBreakdown>;
export type FailureStatsQuery = z.infer<typeof FailureStatsQuery>;
export type FailureGroup = z.infer<typeof FailureGroup>;
export type FailureStats = z.infer<typeof FailureStats>;
export type WorkflowStatsQuery = z.infer<typeof WorkflowStatsQuery>;
export type WorkflowStatsRow = z.infer<typeof WorkflowStatsRow>;
export type WorkflowStats = z.infer<typeof WorkflowStats>;
