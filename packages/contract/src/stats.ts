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

/** The overview's numbers for runs created in the window (REQ-226). */
export const Stats = z.strictObject({
  from: Timestamp,
  to: Timestamp,
  bucket: z.enum(STATS_BUCKETS),
  runs: z.strictObject({
    total: z.int().nonnegative(),
    by_status: ByStatus,
    by_trigger: z.strictObject({ manual: z.int().nonnegative(), webhook: z.int().nonnegative() }),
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
});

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
});

/** Per-workflow run stats (REQ-250): only workflows with a run in the window, by id. */
export const WorkflowStats = z.strictObject({
  from: Timestamp,
  to: Timestamp,
  workflows: z.array(WorkflowStatsRow),
});

export type WorkflowStatsQuery = z.infer<typeof WorkflowStatsQuery>;
export type WorkflowStatsRow = z.infer<typeof WorkflowStatsRow>;
export type WorkflowStats = z.infer<typeof WorkflowStats>;
