import { sql, type Kysely } from 'kysely';
import { DomainError } from '@relay/engine';
import type { Database, RunStatusColumn } from '../schema/tables.js';
import { toSafeInt } from './lease-guard.js';
import type { WorkspaceScope } from './tenancy.js';

export type StatsBucket = 'hour' | 'day';

/** One window of the overview (REQ-226): `from` inclusive, `to` exclusive, on created_at. */
export interface StatsQuery {
  /** RFC 3339 UTC text, at most microseconds, as the run list's bounds (D-305). */
  readonly from: string;
  readonly to: string;
  readonly bucket: StatsBucket;
}

export interface RunStats {
  readonly total: number;
  readonly byStatus: Readonly<Record<RunStatusColumn, number>>;
  readonly byTrigger: Readonly<Record<'manual' | 'webhook' | 'on_failure', number>>;
  /** Over runs created in the window that have both started and finished; null when none have. */
  readonly durationP50Ms: number | null;
  readonly durationP95Ms: number | null;
  readonly aiTokensUsed: number;
  /** Pending now, whatever the window. */
  readonly approvalsPending: number;
  /** Buckets with at least one run, oldest first; the first and last may start outside the window. */
  readonly series: readonly {
    readonly start: Date;
    readonly byStatus: Readonly<Record<RunStatusColumn, number>>;
  }[];
}

/** A window without buckets, optionally one workflow (REQ-250). */
export interface WorkflowStatsQuery {
  readonly from: string;
  readonly to: string;
  readonly workflowId?: string;
  /** Also count each workflow's runs per hour of the window (REQ-250); the caller caps it. */
  readonly hourly?: boolean;
}

/** Runs per hour of the window, oldest first, one entry per started hour. */
export interface HourlyRuns {
  readonly total: readonly number[];
  readonly failed: readonly number[];
}

export interface WorkflowRunStats {
  readonly workflowId: string;
  readonly total: number;
  readonly byStatus: Readonly<Record<RunStatusColumn, number>>;
  readonly durationP50Ms: number | null;
  readonly durationP95Ms: number | null;
  readonly lastRunAt: Date;
  /** Only when the query asks for it. */
  readonly hourly?: HourlyRuns;
}

/** Failed runs in a window, grouped by error code (REQ-238): the dead-letter view. */
export interface FailureGroup {
  /** `error.code`; null for a failed run that recorded none. */
  readonly errorCode: string | null;
  readonly runs: number;
  /** How many of them started their workflow's `on_failure` handler. */
  readonly routed: number;
  /** The newest failure's finish time. */
  readonly lastFailedAt: Date;
  /** The workflows they belong to, by id, at most FAILURE_GROUP_SAMPLE. */
  readonly workflowIds: readonly string[];
  /** The newest runs, newest first, at most FAILURE_GROUP_SAMPLE. */
  readonly recentRunIds: readonly string[];
}

/** How many workflow ids and run ids one failure group lists. */
export const FAILURE_GROUP_SAMPLE = 10;

/** At most this many groups, most runs first. */
export const MAX_FAILURE_GROUPS = 100;

/** The AI spend window (REQ-281): optionally one workflow, or one run. */
export interface AiSpendQuery extends WorkflowStatsQuery {
  readonly runId?: string;
}

/** Booked model calls summed over one slice of the window. */
export interface SpendTotals {
  readonly calls: number;
  readonly promptTokens: number;
  readonly completionTokens: number;
  /** Micro-dollars as digits: a month of spend can pass 2^53. Unpriced calls add nothing. */
  readonly costMicros: string;
  readonly unpricedCalls: number;
  /** Calls the gateway answered from its exact-match cache (REQ-422). */
  readonly cacheHits: number;
}

/** Spend over the window at three levels, from one snapshot so each level sums to the one above. */
export interface AiSpend {
  readonly total: SpendTotals;
  /** The dearest first, at most MAX_SPEND_ROWS. */
  readonly workflows: readonly (SpendTotals & { readonly workflowId: string })[];
  /** The dearest first, at most MAX_SPEND_ROWS. */
  readonly runs: readonly (SpendTotals & { readonly workflowId: string; readonly runId: string })[];
}

/** At most this many workflows and this many runs in one spend answer. */
export const MAX_SPEND_ROWS = 100;

/**
 * Spend over the window split three more ways (REQ-418 part three), from one snapshot so each
 * split sums to the total while it isn't cut.
 */
export interface AiSpendBreakdown {
  readonly total: SpendTotals;
  /** By the model that answered, the dearest first, at most MAX_SPEND_ROWS. */
  readonly models: readonly (SpendTotals & { readonly model: string })[];
  /** By step, the dearest first, at most MAX_SPEND_ROWS. */
  readonly nodes: readonly (SpendTotals & {
    readonly workflowId: string;
    readonly nodeId: string;
  })[];
  /** By UTC calendar day (`YYYY-MM-DD`), oldest first; a 31-day window spans at most 32. */
  readonly days: readonly (SpendTotals & { readonly day: string })[];
}

/** The forecast's read (REQ-429): the ledger from `from` to `to` by UTC day. */
export interface AiSpendDaysQuery {
  readonly from: string;
  readonly to: string;
}

/** One UTC day's booked spend; days with no call are left out. */
export interface SpendDay {
  readonly day: string;
  /** Micro-dollars as digits. */
  readonly costMicros: string;
}

export interface AiSpendDays {
  /** The workspace's first ledger day before `to`, or null when it has none. */
  readonly firstDay: string | null;
  readonly total: readonly SpendDay[];
  /** The dearest MAX_SPEND_ROWS workflows in the read, plus every other with a budget. */
  readonly workflows: readonly {
    readonly workflowId: string;
    readonly days: readonly SpendDay[];
  }[];
  /** The dearest MAX_SPEND_ROWS answering models in the read. */
  readonly models: readonly { readonly model: string; readonly days: readonly SpendDay[] }[];
}

interface SpendSums {
  readonly calls: string | null;
  readonly prompt: string | null;
  readonly completion: string | null;
  readonly cost: string | null;
  readonly unpriced: string | null;
  readonly hits: string | null;
}

const NO_SPEND: SpendTotals = {
  calls: 0,
  promptTokens: 0,
  completionTokens: 0,
  costMicros: '0',
  unpricedCalls: 0,
  cacheHits: 0,
};

// The empty grouping set still answers one row; its sums are null when no call matched.
function spendTotals(r: SpendSums): SpendTotals {
  if (r.calls === null || r.calls === '0') return NO_SPEND;
  return {
    calls: toSafeInt(r.calls, 'calls'),
    promptTokens: toSafeInt(r.prompt ?? '0', 'prompt_tokens'),
    completionTokens: toSafeInt(r.completion ?? '0', 'completion_tokens'),
    costMicros: r.cost ?? '0',
    unpricedCalls: toSafeInt(r.unpriced ?? '0', 'unpriced_calls'),
    cacheHits: toSafeInt(r.hits ?? '0', 'cache_hits'),
  };
}

/** The json_agg of [hour, runs, failed] triples as two arrays over every hour of the window. */
function hoursOf(
  hours: readonly [number, string | number, string | number][] | null,
  slots: number,
): HourlyRuns {
  const total = new Array<number>(slots).fill(0);
  const failed = new Array<number>(slots).fill(0);
  for (const [h, n, f] of hours ?? []) {
    // Postgres counts both the slots and the hours, so one outside is a bug, not a rounding.
    if (!Number.isInteger(h) || h < 0 || h >= slots)
      throw new Error(`hour ${String(h)} is outside the window's ${String(slots)} hours`);
    total[h] = (total[h] ?? 0) + Number(n);
    failed[h] = (failed[h] ?? 0) + Number(f);
  }
  return { total, failed };
}

export interface StatsRepository {
  /** Read-only aggregates over the window; nothing here takes a row lock. */
  runStats(query: StatsQuery): Promise<RunStats>;
  /** The same window per workflow, one row for each with a run in it, ordered by id. */
  workflowStats(query: WorkflowStatsQuery): Promise<readonly WorkflowRunStats[]>;
  /** Runs that failed in the window by error code (REQ-238), most runs first. */
  failureGroups(query: WorkflowStatsQuery): Promise<readonly FailureGroup[]>;
  /** AI spend booked in the window (REQ-281): the total, per workflow and per run. */
  aiSpend(query: AiSpendQuery): Promise<AiSpend>;
  /** The same window by model, by step and by UTC day (REQ-418). */
  aiSpendBreakdown(query: AiSpendQuery): Promise<AiSpendBreakdown>;
  /** Daily spend for the forecast (REQ-429): the total, per workflow and per model. */
  aiSpendDays(query: AiSpendDaysQuery): Promise<AiSpendDays>;
}

export const RUN_STATUS_COLUMNS: readonly RunStatusColumn[] = [
  'queued',
  'running',
  'waiting_approval',
  'succeeded',
  'failed',
  'cancelled',
];

const BOUND = /^(?!0000)\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,6})?Z$/;

const zeroStatuses = (): Record<RunStatusColumn, number> => ({
  queued: 0,
  running: 0,
  waiting_approval: 0,
  succeeded: 0,
  failed: 0,
  cancelled: 0,
});

const isStatus = (s: string): s is RunStatusColumn => RUN_STATUS_COLUMNS.some((x) => x === s);

const round = (v: number | null | undefined): number | null =>
  v === null || v === undefined ? null : Math.round(v);

function checkBounds(from: string, to: string): void {
  if (!BOUND.test(from) || !BOUND.test(to))
    throw new DomainError('invalid_argument', 'from and to must be RFC 3339 UTC times');
}

/** Overview aggregates (REQ-226, D-309), scoped to the workspace like every api read. */
export function createStatsRepository(
  db: Kysely<Database>,
  scope?: WorkspaceScope,
): StatsRepository {
  const ws = scope?.workspaceId;
  return {
    async runStats(query) {
      const { from, to, bucket } = query;
      checkBounds(from, to);
      // Turning read-only is allowed mid-transaction; after this nothing in it can write.
      await sql`SET LOCAL transaction_read_only = on`.execute(db);
      const inWindow = sql<boolean>`created_at >= ${from}::timestamptz AND created_at < ${to}::timestamptz`;
      const inWs = ws === undefined ? sql<boolean>`true` : sql<boolean>`workspace_id = ${ws}`;

      // One statement reads the window once, so totals, series and percentiles share a snapshot
      // and agree with each other; at READ COMMITTED separate statements could each see a
      // different set of runs. date_trunc runs on UTC wall time, so buckets start on the UTC
      // hour or day (the first and last can cover only part of the window).
      const rows = await sql<{
        start: Date | null;
        status: string | null;
        trigger_type: string | null;
        n: string | null;
        tokens: string | null;
        p50: number | null;
        p95: number | null;
      }>`
        WITH w AS MATERIALIZED (
          SELECT date_trunc(${bucket}, created_at AT TIME ZONE 'UTC') AT TIME ZONE 'UTC' AS start,
                 status, trigger_type,
                 greatest(ai_tokens_used - recovery_inherited_ai_tokens, 0) AS ai_tokens_used,
                 extract(epoch FROM finished_at - started_at) * 1000 AS ms
          FROM runs WHERE ${inWindow} AND ${inWs}),
        g AS (
          SELECT start, status, trigger_type, count(*) AS n,
                 coalesce(sum(ai_tokens_used), 0) AS tokens
          FROM w GROUP BY 1, 2, 3),
        p AS (
          SELECT percentile_cont(0.5) WITHIN GROUP (ORDER BY ms) AS p50,
                 percentile_cont(0.95) WITHIN GROUP (ORDER BY ms) AS p95
          FROM w WHERE ms IS NOT NULL)
        SELECT g.start, g.status, g.trigger_type, g.n, g.tokens, p.p50, p.p95
        FROM p LEFT JOIN g ON true ORDER BY g.start`.execute(db);

      // Another table, so another snapshot; it is "pending now" and ignores the window anyway.
      const pending = await sql<{ n: string }>`
        SELECT count(*) AS n FROM approvals WHERE status = 'pending' AND ${inWs}`.execute(db);

      const byStatus = zeroStatuses();
      const byTrigger = { manual: 0, webhook: 0, on_failure: 0 };
      const buckets = new Map<number, Record<RunStatusColumn, number>>();
      let total = 0;
      let tokens = 0;
      for (const r of rows.rows) {
        if (r.start === null || r.status === null || r.trigger_type === null) continue;
        // The runs status CHECK makes this unreachable; failing loudly beats a total that
        // no longer equals the sum of by_status.
        if (!isStatus(r.status)) throw new Error(`unknown run status ${r.status}`);
        const n = Number(r.n);
        byStatus[r.status] += n;
        if (
          r.trigger_type === 'manual' ||
          r.trigger_type === 'webhook' ||
          r.trigger_type === 'on_failure'
        )
          byTrigger[r.trigger_type] += n;
        total += n;
        tokens += Number(r.tokens);
        const key = r.start.getTime();
        const row = buckets.get(key) ?? zeroStatuses();
        row[r.status] += n;
        buckets.set(key, row);
      }
      const d = rows.rows[0];
      return {
        total,
        byStatus,
        byTrigger,
        durationP50Ms: round(d?.p50),
        durationP95Ms: round(d?.p95),
        aiTokensUsed: tokens,
        approvalsPending: Number(pending.rows[0]?.n ?? 0),
        series: [...buckets.entries()].map(([start, s]) => ({
          start: new Date(start),
          byStatus: s,
        })),
      };
    },

    async workflowStats(query) {
      const { from, to, workflowId, hourly } = query;
      checkBounds(from, to);
      await sql`SET LOCAL transaction_read_only = on`.execute(db);
      const inWs = ws === undefined ? sql<boolean>`true` : sql<boolean>`workspace_id = ${ws}`;
      const inWf =
        workflowId === undefined ? sql<boolean>`true` : sql<boolean>`workflow_id = ${workflowId}`;
      // One statement, so each row's counts and percentiles share a snapshot. With a workflow it
      // rides runs_workflow_created_idx; without, the created_at range as /stats does. Ordered-set
      // aggregates skip nulls, so runs that haven't both started and finished drop out of p50/p95.
      const rows = await sql<{
        workflow_id: string;
        status: string;
        n: string;
        p50: number | null;
        p95: number | null;
        last: Date;
        hours: [number, string | number, string | number][] | null;
        slots: number;
      }>`
        WITH w AS (
          SELECT workflow_id, status, created_at,
                 extract(epoch FROM finished_at - started_at) * 1000 AS ms
          FROM runs
          WHERE created_at >= ${from}::timestamptz AND created_at < ${to}::timestamptz
            AND ${inWs} AND ${inWf}),
        p AS (
          SELECT workflow_id,
                 percentile_cont(0.5) WITHIN GROUP (ORDER BY ms) AS p50,
                 percentile_cont(0.95) WITHIN GROUP (ORDER BY ms) AS p95,
                 max(created_at) AS last
          FROM w GROUP BY workflow_id),
        g AS (SELECT workflow_id, status, count(*) AS n FROM w GROUP BY 1, 2),
        -- Hour i holds runs created in [from + i h, from + (i + 1) h), still from the one snapshot.
        hb AS (
          SELECT workflow_id,
                 floor(extract(epoch FROM created_at - ${from}::timestamptz) / 3600)::int AS h,
                 count(*) AS n, count(*) FILTER (WHERE status = 'failed') AS f
          FROM w WHERE ${hourly === true ? sql<boolean>`true` : sql<boolean>`false`}
          GROUP BY 1, 2),
        ha AS (
          SELECT workflow_id, json_agg(json_build_array(h, n, f)) AS hours
          FROM hb GROUP BY workflow_id)
        SELECT g.workflow_id, g.status, g.n, p.p50, p.p95, p.last, ha.hours,
               -- Started hours in [from, to), at the bounds' own microsecond precision.
               greatest(1, ceil(extract(epoch FROM ${to}::timestamptz - ${from}::timestamptz)
                 / 3600))::int AS slots
        FROM g JOIN p USING (workflow_id) LEFT JOIN ha USING (workflow_id)
        ORDER BY g.workflow_id COLLATE "C", g.status`.execute(db);

      // Rows come grouped by workflow (ORDER BY), so a Map keeps that order.
      const byId = new Map<
        string,
        WorkflowRunStats & { byStatus: Record<RunStatusColumn, number> }
      >();
      for (const r of rows.rows) {
        if (!isStatus(r.status)) throw new Error(`unknown run status ${r.status}`);
        const n = Number(r.n);
        const seen = byId.get(r.workflow_id);
        const row = seen ?? {
          workflowId: r.workflow_id,
          total: 0,
          byStatus: zeroStatuses(),
          durationP50Ms: round(r.p50),
          durationP95Ms: round(r.p95),
          lastRunAt: r.last,
          ...(hourly === true ? { hourly: hoursOf(r.hours, r.slots) } : {}),
        };
        row.byStatus[r.status] += n;
        byId.set(r.workflow_id, { ...row, total: row.total + n });
      }
      return [...byId.values()];
    },

    async failureGroups(query) {
      const { from, to, workflowId } = query;
      checkBounds(from, to);
      await sql`SET LOCAL transaction_read_only = on`.execute(db);
      const inWs = ws === undefined ? sql<boolean>`true` : sql<boolean>`r.workspace_id = ${ws}`;
      const inWf =
        workflowId === undefined ? sql<boolean>`true` : sql<boolean>`r.workflow_id = ${workflowId}`;
      // runs_finished_iff_terminal guarantees every failed run has finished_at, so a direct range
      // lets runs_finished_idx serve the window. One statement keeps counts and samples consistent.
      const rows = await sql<{
        code: string | null;
        n: string;
        routed: string;
        last: Date;
        workflow_ids: string[];
        run_ids: string[];
      }>`
        WITH failed AS (
          SELECT r.id, r.workspace_id, r.workflow_id, r.finished_at AS failed_at, r.error->>'code' AS code
          FROM runs r
          WHERE r.status = 'failed'
            AND r.finished_at >= ${from}::timestamptz AND r.finished_at < ${to}::timestamptz
            AND ${inWs} AND ${inWf})
        SELECT code, count(*) AS n,
               count(*) FILTER (WHERE EXISTS (
                 SELECT 1 FROM runs h WHERE h.workspace_id = f.workspace_id AND h.failure_of = f.id
               )) AS routed,
               max(failed_at) AS last,
               (array_agg(DISTINCT workflow_id ORDER BY workflow_id))[1:${FAILURE_GROUP_SAMPLE}]
                 AS workflow_ids,
               (array_agg(id ORDER BY failed_at DESC, id DESC))[1:${FAILURE_GROUP_SAMPLE}]
                 AS run_ids
        FROM failed f GROUP BY code
        ORDER BY count(*) DESC, code COLLATE "C" NULLS LAST
        LIMIT ${MAX_FAILURE_GROUPS}`.execute(db);
      return rows.rows.map((r) => ({
        errorCode: r.code,
        runs: Number(r.n),
        routed: Number(r.routed),
        lastFailedAt: r.last,
        workflowIds: r.workflow_ids,
        recentRunIds: r.run_ids,
      }));
    },

    async aiSpend(query) {
      const { from, to, workflowId, runId } = query;
      checkBounds(from, to);
      await sql`SET LOCAL transaction_read_only = on`.execute(db);
      const inWs = ws === undefined ? sql<boolean>`true` : sql<boolean>`workspace_id = ${ws}`;
      const inWf =
        workflowId === undefined ? sql<boolean>`true` : sql<boolean>`workflow_id = ${workflowId}`;
      const inRun = runId === undefined ? sql<boolean>`true` : sql<boolean>`run_id = ${runId}`;
      // One statement, so the three levels read the same rows and each sums to the one above.
      // The level is how many keys a grouping set has: 0 the total, 1 a workflow, 2 a run.
      const rows = await sql<{
        level: number;
        workflow_id: string | null;
        run_id: string | null;
        calls: string;
        prompt: string;
        completion: string;
        cost: string;
        unpriced: string;
        hits: string;
      }>`
        WITH g AS (
          SELECT 2 - GROUPING(workflow_id) - GROUPING(run_id) AS level, workflow_id, run_id,
                 count(*) AS calls, sum(prompt_tokens) AS prompt,
                 sum(completion_tokens) AS completion, coalesce(sum(cost_micros), 0) AS cost,
                 count(*) FILTER (WHERE cost_source = 'unpriced') AS unpriced,
                 count(*) FILTER (WHERE cache_hit) AS hits
          FROM ai_cost_ledger
          WHERE created_at >= ${from}::timestamptz AND created_at < ${to}::timestamptz
            AND ${inWs} AND ${inWf} AND ${inRun}
          GROUP BY GROUPING SETS ((), (workflow_id), (workflow_id, run_id))
        )
        SELECT level, workflow_id, run_id, calls::text, prompt::text, completion::text,
               cost::text, unpriced::text, hits::text
        FROM (
          SELECT g.*, row_number() OVER (
            PARTITION BY level ORDER BY cost DESC, workflow_id COLLATE "C", run_id COLLATE "C"
          ) AS rn
          FROM g
        ) ranked
        WHERE rn <= ${MAX_SPEND_ROWS}
        ORDER BY level, rn`.execute(db);
      const totals = (r: (typeof rows.rows)[number]): SpendTotals => ({
        calls: toSafeInt(r.calls, 'calls'),
        promptTokens: toSafeInt(r.prompt, 'prompt_tokens'),
        completionTokens: toSafeInt(r.completion, 'completion_tokens'),
        costMicros: r.cost,
        unpricedCalls: toSafeInt(r.unpriced, 'unpriced_calls'),
        cacheHits: toSafeInt(r.hits, 'cache_hits'),
      });
      const empty: SpendTotals = {
        calls: 0,
        promptTokens: 0,
        completionTokens: 0,
        costMicros: '0',
        unpricedCalls: 0,
        cacheHits: 0,
      };
      const total = rows.rows.find((r) => r.level === 0);
      return {
        // The empty grouping set still answers one row; its sums are null when no call matched.
        total: total === undefined || total.calls === '0' ? empty : totals(total),
        workflows: rows.rows.flatMap((r) =>
          r.level === 1 && r.workflow_id !== null
            ? [{ workflowId: r.workflow_id, ...totals(r) }]
            : [],
        ),
        runs: rows.rows.flatMap((r) =>
          r.level === 2 && r.workflow_id !== null && r.run_id !== null
            ? [{ workflowId: r.workflow_id, runId: r.run_id, ...totals(r) }]
            : [],
        ),
      };
    },

    async aiSpendBreakdown(query) {
      const { from, to, workflowId, runId } = query;
      checkBounds(from, to);
      await sql`SET LOCAL transaction_read_only = on`.execute(db);
      const inWs = ws === undefined ? sql<boolean>`true` : sql<boolean>`workspace_id = ${ws}`;
      const inWf =
        workflowId === undefined ? sql<boolean>`true` : sql<boolean>`workflow_id = ${workflowId}`;
      const inRun = runId === undefined ? sql<boolean>`true` : sql<boolean>`run_id = ${runId}`;
      // One statement, so every split reads the same rows as the total. GROUPING's bit mask
      // names the split: 15 the total, 7 a model, 9 a step, 14 a day. Days are UTC dates, so a
      // call at 23:59:59.999999Z stays on its own day; the label goes through a plain timestamp
      // so the session's TimeZone can't move it.
      const rows = await sql<
        SpendSums & {
          split: number;
          model: string | null;
          workflow_id: string | null;
          node_id: string | null;
          day: string | null;
        }
      >`
        WITH l AS (
          SELECT model_returned, workflow_id, node_id,
                 (created_at AT TIME ZONE 'UTC')::date AS day,
                 prompt_tokens, completion_tokens, cost_micros, cost_source, cache_hit
          FROM ai_cost_ledger
          WHERE created_at >= ${from}::timestamptz AND created_at < ${to}::timestamptz
            AND ${inWs} AND ${inWf} AND ${inRun}
        ), g AS (
          SELECT GROUPING(model_returned, workflow_id, node_id, day) AS split,
                 model_returned AS model, workflow_id, node_id, day,
                 count(*) AS calls, sum(prompt_tokens) AS prompt,
                 sum(completion_tokens) AS completion, coalesce(sum(cost_micros), 0) AS cost,
                 count(*) FILTER (WHERE cost_source = 'unpriced') AS unpriced,
                 count(*) FILTER (WHERE cache_hit) AS hits
          FROM l
          GROUP BY GROUPING SETS ((), (model_returned), (workflow_id, node_id), (day))
        )
        SELECT split, model, workflow_id, node_id, to_char(day::timestamp, 'YYYY-MM-DD') AS day,
               calls::text, prompt::text, completion::text, cost::text, unpriced::text,
               hits::text
        FROM (
          SELECT g.*, row_number() OVER (
            PARTITION BY split
            ORDER BY cost DESC, model COLLATE "C", workflow_id COLLATE "C", node_id COLLATE "C", day
          ) AS rn
          FROM g
        ) ranked
        WHERE rn <= ${MAX_SPEND_ROWS}
        ORDER BY split, rn`.execute(db);
      const total = rows.rows.find((r) => r.split === 15);
      return {
        total: total === undefined ? NO_SPEND : spendTotals(total),
        models: rows.rows.flatMap((r) =>
          r.split === 7 && r.model !== null ? [{ model: r.model, ...spendTotals(r) }] : [],
        ),
        nodes: rows.rows.flatMap((r) =>
          r.split === 9 && r.workflow_id !== null && r.node_id !== null
            ? [{ workflowId: r.workflow_id, nodeId: r.node_id, ...spendTotals(r) }]
            : [],
        ),
        // A 31-day window spans at most 32 days, so the cap never cuts this list.
        days: rows.rows
          .flatMap((r) =>
            r.split === 14 && r.day !== null ? [{ day: r.day, ...spendTotals(r) }] : [],
          )
          .sort((a, b) => (a.day < b.day ? -1 : a.day > b.day ? 1 : 0)),
      };
    },
    async aiSpendDays(query) {
      const { from, to } = query;
      checkBounds(from, to);
      await sql`SET LOCAL transaction_read_only = on`.execute(db);
      const inWs = ws === undefined ? sql<boolean>`true` : sql<boolean>`workspace_id = ${ws}`;
      // One statement, so the first day, the total and both splits share a snapshot. GROUPING's
      // mask names the split: 3 the total, 1 a workflow, 2 a model. A key is kept when it is
      // among the dearest in the read, or is a workflow with a budget, so its outlook has days.
      // Both columns are NOT NULL, so `key` is the split's one key and the join can hash on it;
      // IS NOT DISTINCT FROM can't hash and grew with workflows squared (D-1501).
      const rows = await sql<{
        first_day: string | null;
        split: number | null;
        workflow_id: string | null;
        model: string | null;
        day: string | null;
        cost: string | null;
      }>`
        WITH l AS (
          SELECT workflow_id, model_returned, (created_at AT TIME ZONE 'UTC')::date AS day,
                 cost_micros
          FROM ai_cost_ledger
          WHERE created_at >= ${from}::timestamptz AND created_at < ${to}::timestamptz AND ${inWs}
        ), g AS (
          SELECT GROUPING(workflow_id, model_returned) AS split, workflow_id,
                 model_returned AS model, coalesce(workflow_id, model_returned) AS key, day,
                 coalesce(sum(cost_micros), 0) AS cost
          FROM l
          GROUP BY GROUPING SETS ((day), (workflow_id, day), (model_returned, day))
        ), ranked AS (
          SELECT split, key, row_number() OVER (
            PARTITION BY split ORDER BY sum(cost) DESC, key COLLATE "C"
          ) AS rn
          FROM g WHERE split <> 3 GROUP BY split, key
        ), kept AS (
          SELECT g.split, g.workflow_id, g.model, to_char(g.day::timestamp, 'YYYY-MM-DD') AS day,
                 g.cost::text AS cost
          FROM g LEFT JOIN ranked r ON r.split = g.split AND r.key = g.key
          WHERE g.split = 3 OR r.rn <= ${MAX_SPEND_ROWS}
             OR (g.split = 1 AND EXISTS (
               SELECT 1 FROM ai_budgets b
               WHERE b.scope = 'workflow' AND b.workflow_id = g.workflow_id AND ${inWs}))
        ), f AS (
          SELECT to_char(((min(created_at) AT TIME ZONE 'UTC')::date)::timestamp, 'YYYY-MM-DD')
                   AS first_day
          FROM ai_cost_ledger WHERE created_at < ${to}::timestamptz AND ${inWs}
        )
        SELECT f.first_day, kept.split, kept.workflow_id, kept.model, kept.day, kept.cost
        FROM f LEFT JOIN kept ON true
        ORDER BY kept.split, kept.workflow_id COLLATE "C", kept.model COLLATE "C", kept.day`.execute(
        db,
      );
      const total: SpendDay[] = [];
      const workflows = new Map<string, SpendDay[]>();
      const models = new Map<string, SpendDay[]>();
      const push = (m: Map<string, SpendDay[]>, key: string, d: SpendDay): void => {
        const list = m.get(key);
        if (list === undefined) m.set(key, [d]);
        else list.push(d);
      };
      for (const r of rows.rows) {
        if (r.day === null || r.cost === null) continue;
        const d = { day: r.day, costMicros: r.cost };
        if (r.split === 3) total.push(d);
        else if (r.split === 1 && r.workflow_id !== null) push(workflows, r.workflow_id, d);
        else if (r.split === 2 && r.model !== null) push(models, r.model, d);
      }
      return {
        firstDay: rows.rows[0]?.first_day ?? null,
        total,
        workflows: [...workflows].map(([workflowId, days]) => ({ workflowId, days })),
        models: [...models].map(([model, days]) => ({ model, days })),
      };
    },
  };
}
