import { sql, type Kysely } from 'kysely';
import { DomainError } from '@relay/engine';
import type { Database, RunStatusColumn } from '../schema/tables.js';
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
  readonly byTrigger: Readonly<Record<'manual' | 'webhook', number>>;
  /** Over runs that both started and finished in the window; null when none did. */
  readonly durationP50Ms: number | null;
  readonly durationP95Ms: number | null;
  readonly aiTokensUsed: number;
  /** Pending now, whatever the window. */
  readonly approvalsPending: number;
  /** Buckets with at least one run, oldest first. */
  readonly series: readonly {
    readonly start: Date;
    readonly byStatus: Readonly<Record<RunStatusColumn, number>>;
  }[];
}

export interface StatsRepository {
  /** Read-only aggregates over the window; nothing here takes a row lock. */
  runStats(query: StatsQuery): Promise<RunStats>;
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

/** Overview aggregates (REQ-226, D-309), scoped to the workspace like every api read. */
export function createStatsRepository(
  db: Kysely<Database>,
  scope?: WorkspaceScope,
): StatsRepository {
  const ws = scope?.workspaceId;
  return {
    async runStats(query) {
      const { from, to, bucket } = query;
      if (!BOUND.test(from) || !BOUND.test(to))
        throw new DomainError('invalid_argument', 'from and to must be RFC 3339 UTC times');
      // Turning read-only is allowed mid-transaction; after this nothing in it can write.
      await sql`SET LOCAL transaction_read_only = on`.execute(db);
      const inWindow = sql<boolean>`created_at >= ${from}::timestamptz AND created_at < ${to}::timestamptz`;
      const inWs = ws === undefined ? sql<boolean>`true` : sql<boolean>`workspace_id = ${ws}`;

      const totals = await sql<{
        status: string;
        trigger_type: 'manual' | 'webhook';
        n: string;
        tokens: string;
      }>`SELECT status, trigger_type, count(*) AS n, coalesce(sum(ai_tokens_used), 0) AS tokens
         FROM runs WHERE ${inWindow} AND ${inWs}
         GROUP BY status, trigger_type`.execute(db);

      const durations = await sql<{ p50: number | null; p95: number | null }>`
        SELECT percentile_cont(0.5) WITHIN GROUP (ORDER BY ms) AS p50,
               percentile_cont(0.95) WITHIN GROUP (ORDER BY ms) AS p95
        FROM (SELECT extract(epoch FROM finished_at - started_at) * 1000 AS ms
              FROM runs
              WHERE ${inWindow} AND ${inWs}
                AND started_at IS NOT NULL AND finished_at IS NOT NULL) d`.execute(db);

      // date_trunc on UTC wall time, so a bucket starts on the UTC hour or day.
      const series = await sql<{ start: Date; status: string; n: string }>`
        SELECT date_trunc(${bucket}, created_at AT TIME ZONE 'UTC') AT TIME ZONE 'UTC' AS start,
               status, count(*) AS n
        FROM runs WHERE ${inWindow} AND ${inWs}
        GROUP BY 1, 2 ORDER BY 1`.execute(db);

      const pending = await sql<{ n: string }>`
        SELECT count(*) AS n FROM approvals WHERE status = 'pending' AND ${inWs}`.execute(db);

      const byStatus = zeroStatuses();
      const byTrigger = { manual: 0, webhook: 0 };
      let total = 0;
      let tokens = 0;
      for (const r of totals.rows) {
        const n = Number(r.n);
        if (isStatus(r.status)) byStatus[r.status] += n;
        byTrigger[r.trigger_type] += n;
        total += n;
        tokens += Number(r.tokens);
      }
      const buckets = new Map<number, Record<RunStatusColumn, number>>();
      for (const r of series.rows) {
        const key = r.start.getTime();
        const row = buckets.get(key) ?? zeroStatuses();
        if (isStatus(r.status)) row[r.status] += Number(r.n);
        buckets.set(key, row);
      }
      const d = durations.rows[0];
      const round = (v: number | null | undefined): number | null =>
        v === null || v === undefined ? null : Math.round(v);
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
  };
}
