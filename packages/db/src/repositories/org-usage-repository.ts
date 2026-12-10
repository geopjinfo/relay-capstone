import { sql, type Kysely } from 'kysely';
import { z } from 'zod';
import { DatabaseFailureError } from '@relay/engine';
import { sqlState } from '../errors.js';
import type { Database } from '../schema/tables.js';

/** The usage page's metrics (REQ-755), in the order it shows them. */
export const ORG_USAGE_METRICS = [
  'runs',
  'steps',
  'ai_spend_micros',
  'members',
  'workspaces',
  'workflows',
  'storage_bytes',
] as const;
export type OrgUsageMetric = (typeof ORG_USAGE_METRICS)[number];

/**
 * Which spend the AI line counts: the operator's key only, which the plan's limit caps
 * (D-2261), or all of it where no plan limit applies (single mode).
 */
export type OrgUsageAiMeter = 'ai_spend_micros' | 'ai_operator_spend_micros';

export interface OrgUsageCount {
  readonly metric: OrgUsageMetric;
  /** The whole org's use, as the plan gate counts it. */
  readonly used: number;
  /** A live count per workspace, by workspace id; empty for `workspaces`. */
  readonly byWorkspace: readonly { readonly workspaceId: string; readonly used: number }[];
}

export interface OrgUsagePeriod {
  /** The current UTC month, from the database's clock, as the counts use it. */
  readonly start: Date;
  readonly end: Date;
  /** The org's latest rollup; null when it has none or the counters aren't read. */
  readonly countedAt: Date | null;
}

/** The current use of the org of the transaction's workspace (REQ-755). */
export interface OrgUsageRepository {
  /** Starts the read's statement timeout for the rest of the transaction; call it first. */
  bound(): Promise<void>;
  /**
   * Every metric's use; refused (42501) unless `userId` is one of the org's owners or admins.
   * Throws OrgUsageTimeoutError past the read's statement timeout.
   */
  usage(userId: string, aiMeter: OrgUsageAiMeter): Promise<readonly OrgUsageCount[]>;
  /** Throws OrgUsageTimeoutError past the read's statement timeout. */
  period(): Promise<OrgUsagePeriod>;
}

/**
 * How long the usage read may run (REQ-755, D-2321). Its live counts and storage measure scan
 * the org's stored rows, so a large org's read is cut here rather than holding a connection.
 */
export const ORG_USAGE_TIMEOUT_MS = 5_000;

const STATEMENT_TIMEOUT = '57014';
// The pool's lock_timeout: a read stuck behind a lock is as busy as one past its own timeout.
const LOCK_TIMEOUT = '55P03';

/** The usage read ran past its statement timeout; the transaction is aborted and keeps nothing. */
export class OrgUsageTimeoutError extends DatabaseFailureError {
  override readonly name = 'OrgUsageTimeoutError';
  override readonly code = 'org_usage_timeout';
  constructor(
    readonly timeoutMs: number,
    options?: ErrorOptions,
  ) {
    super(`the org usage read ran past ${String(timeoutMs)} ms`, options);
  }
}

/** Rethrows a statement or lock timeout as OrgUsageTimeoutError, anything else as it is. */
export function rethrowUsageTimeout(err: unknown, timeoutMs: number): never {
  if (sqlState(err) === STATEMENT_TIMEOUT || sqlState(err) === LOCK_TIMEOUT)
    throw new OrgUsageTimeoutError(timeoutMs, { cause: err });
  throw err;
}

const usageRow = z.object({
  metric: z.enum(ORG_USAGE_METRICS),
  workspace_id: z.string().nullable(),
  // bigint comes back as text from pg; a count or a byte total never passes 2^53.
  used: z.coerce.number().int().nonnegative(),
});

const periodRow = z.object({
  period_start: z.date(),
  period_end: z.date(),
  counted_at: z.date().nullable(),
});

/**
 * Reads through an owner's function, since the api role sees only its own workspace's rows.
 * `counters`: the REQ-751 rollup is on, so closed days come from its counters, as the plan gate
 * reads them (`relay_plan_usage`); off, everything is a live count of the month.
 */
export function createOrgUsageRepository(
  db: Kysely<Database>,
  opts: { readonly counters: boolean; readonly timeoutMs?: number },
): OrgUsageRepository {
  const timeoutMs = opts.timeoutMs ?? ORG_USAGE_TIMEOUT_MS;
  const timedOut = (err: unknown): never => rethrowUsageTimeout(err, timeoutMs);
  return {
    async bound() {
      // Local to the transaction, so the pooled connection keeps its own timeout afterwards.
      await sql`SELECT set_config('statement_timeout', ${String(timeoutMs)}, true)`.execute(db);
    },
    async usage(userId, aiMeter) {
      const res = await sql`
        SELECT metric, workspace_id, used
          FROM relay_org_usage(${userId}, ${opts.counters}, ${aiMeter})`
        .execute(db)
        .catch(timedOut);
      const totals = new Map<OrgUsageMetric, number>();
      const split = new Map<OrgUsageMetric, { workspaceId: string; used: number }[]>();
      for (const raw of res.rows) {
        const row = usageRow.parse(raw);
        if (row.workspace_id === null) {
          totals.set(row.metric, row.used);
        } else if (row.metric !== 'workspaces') {
          const list = split.get(row.metric) ?? [];
          list.push({ workspaceId: row.workspace_id, used: row.used });
          split.set(row.metric, list);
        }
      }
      return ORG_USAGE_METRICS.map((metric) => {
        const used = totals.get(metric);
        // The function answers every metric; a missing total is a broken function, not a zero.
        if (used === undefined) throw new Error(`relay_org_usage gave no total for ${metric}`);
        const byWorkspace = (split.get(metric) ?? []).sort((a, b) =>
          a.workspaceId < b.workspaceId ? -1 : a.workspaceId > b.workspaceId ? 1 : 0,
        );
        return { metric, used, byWorkspace };
      });
    },
    async period() {
      // The org filter repeats the table's row policy, so an owner's connection reads the same.
      const res = await sql`
        SELECT date_trunc('month', now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC' AS period_start,
               (date_trunc('month', now() AT TIME ZONE 'UTC') + interval '1 month')
                 AT TIME ZONE 'UTC' AS period_end,
               CASE WHEN ${opts.counters}::boolean THEN (
                 SELECT max(u.counted_at) FROM org_usage_daily u
                  WHERE u.org_id = (SELECT w.org_id FROM workspaces w
                                     WHERE w.id = current_setting('relay.workspace_id', true))
                    -- This month's counters only: relay_org_usage reads them only then.
                    AND u.day >= date_trunc('month', now() AT TIME ZONE 'UTC')::date)
               END AS counted_at`
        .execute(db)
        .catch(timedOut);
      const row = periodRow.parse(res.rows[0]);
      return { start: row.period_start, end: row.period_end, countedAt: row.counted_at };
    },
  };
}
