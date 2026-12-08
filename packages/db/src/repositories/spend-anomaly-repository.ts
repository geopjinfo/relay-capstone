import { sql, type Kysely } from 'kysely';
import { DomainError } from '@relay/engine';
import type { Database } from '../schema/tables.js';
import { DEFAULT_SCOPE, type WorkspaceScope } from './tenancy.js';

export type AnomalySubjectKind = 'workflow' | 'model';
export type AnomalyMetric = 'daily_spend' | 'cost_per_run';
/** Each factor is the day's value over its trailing median. */
export type AnomalyFactors = Readonly<
  Partial<Record<'runs' | 'calls_per_run' | 'tokens_per_call' | 'cost_per_token', number>>
>;

/** One subject's ledger on one UTC day. */
export interface AnomalyDayMetrics {
  /** `YYYY-MM-DD`, UTC. */
  readonly day: string;
  /** Micro-dollars as digits; unpriced calls count as nothing. */
  readonly costMicros: string;
  readonly runs: number;
  readonly calls: number;
  readonly tokens: number;
  /** Calls after a step attempt's first: repair calls, and an agent's later turns. */
  readonly laterCalls: number;
  /** Calls a different model answered than the one asked for. */
  readonly fallbackCalls: number;
  /** The newest ai_prices row that priced a call that day, or null when none did. */
  readonly newestPriceId: number | null;
  /** The model that answered most calls that day; for a model subject, the model. */
  readonly topModel: string;
}

export interface AnomalySubjectDays {
  readonly kind: AnomalySubjectKind;
  readonly subject: string;
  /** Only days with ledger rows, oldest first. */
  readonly days: readonly AnomalyDayMetrics[];
}

export interface AnomalyMetricsQuery {
  /** The day the sweep judges, `YYYY-MM-DD`; the 28 days before it are its history. */
  readonly day: string;
  /** Only subjects that spent at least this on `day` are read: no smaller one can be flagged. */
  readonly floorMicros: bigint;
  /** The dearest this many subjects on `day`, so the read stays bounded. */
  readonly maxSubjects: number;
}

export interface NewSpendAnomaly {
  readonly id: string;
  readonly kind: AnomalySubjectKind;
  readonly subject: string;
  readonly day: string;
  readonly metric: AnomalyMetric;
  readonly valueMicros: bigint;
  readonly medianMicros: bigint;
  readonly score: number;
  readonly driver: string;
  readonly factors: AnomalyFactors;
}

export interface SpendAnomaly {
  readonly id: string;
  /** Digits, unique: what a delivery's event id is made from. */
  readonly seq: string;
  readonly workspaceId: string;
  readonly kind: AnomalySubjectKind;
  readonly subject: string;
  readonly day: string;
  readonly metric: AnomalyMetric;
  readonly valueMicros: string;
  readonly medianMicros: string;
  readonly score: number;
  readonly driver: string;
  readonly factors: AnomalyFactors;
  readonly createdAt: Date;
  readonly acknowledgedAt: Date | null;
  readonly acknowledgedBy: string | null;
}

export type AcknowledgeOutcome =
  | { readonly kind: 'acknowledged'; readonly anomaly: SpendAnomaly }
  | { readonly kind: 'already'; readonly anomaly: SpendAnomaly }
  | { readonly kind: 'not_found' };

/** AI spend anomaly flags (REQ-598): the ledger read the sweep judges, and the flags it keeps. */
export interface SpendAnomalyRepository {
  /** The database's clock, which stamps the ledger rows the sweep rolls up. */
  clock(): Promise<Date>;
  /** The days in [day - 28, day] not rolled up yet, oldest first. */
  unrolledDays(day: string): Promise<readonly string[]>;
  /**
   * Rolls one ended UTC day of the ledger up per workflow and model, marks it rolled, and drops
   * rollups past the window. Safe to repeat: a day already rolled adds nothing.
   */
  rollUp(day: string): Promise<void>;
  /** Each candidate subject's rolled-up days in [day - 28, day]. */
  dailyMetrics(query: AnomalyMetricsQuery): Promise<readonly AnomalySubjectDays[]>;
  /** Whether a sweep has already judged this UTC day for the workspace. */
  judged(day: string): Promise<boolean>;
  /** Records the rolled day as judged; false when another sweep got there first. */
  markJudged(day: string, flags: number): Promise<boolean>;
  /** Inserts the flags not yet recorded; returns only the ones this call inserted. */
  record(flags: readonly NewSpendAnomaly[]): Promise<readonly SpendAnomaly[]>;
  /** Open flags first, then the newest day; at most `limit`. */
  list(limit: number): Promise<readonly SpendAnomaly[]>;
  acknowledge(id: string, by: string): Promise<AcknowledgeOutcome>;
}

const DAY = /^\d{4}-\d{2}-\d{2}$/;
const HISTORY_DAYS = 28;
/** Rollups are kept a week past the window, then deleted. */
const KEEP_DAYS = HISTORY_DAYS + 7;

function checkDay(day: string): void {
  if (!DAY.test(day) || Number.isNaN(Date.parse(`${day}T00:00:00Z`))) {
    throw new DomainError('invalid_argument', `not a UTC day: ${day}`);
  }
}

interface AnomalyRow {
  id: string;
  seq: string;
  workspace_id: string;
  subject_kind: AnomalySubjectKind;
  subject: string;
  day: string;
  metric: AnomalyMetric;
  value_micros: string;
  median_micros: string;
  score: string;
  driver: string;
  factors: AnomalyFactors;
  created_at: Date;
  acknowledged_at: Date | null;
  acknowledged_by: string | null;
}

const COLUMNS = sql`id, seq::text AS seq, workspace_id, subject_kind, subject, to_char(day::timestamp, 'YYYY-MM-DD') AS day,
  metric, value_micros::text AS value_micros, median_micros::text AS median_micros,
  score::text AS score, driver, factors, created_at, acknowledged_at, acknowledged_by`;

const toAnomaly = (r: AnomalyRow): SpendAnomaly => ({
  id: r.id,
  seq: r.seq,
  workspaceId: r.workspace_id,
  kind: r.subject_kind,
  subject: r.subject,
  day: r.day,
  metric: r.metric,
  valueMicros: r.value_micros,
  medianMicros: r.median_micros,
  score: Number(r.score),
  driver: r.driver,
  factors: r.factors,
  createdAt: r.created_at,
  acknowledgedAt: r.acknowledged_at,
  acknowledgedBy: r.acknowledged_by,
});

export function createSpendAnomalyRepository(
  db: Kysely<Database>,
  scope: WorkspaceScope = DEFAULT_SCOPE,
): SpendAnomalyRepository {
  const ws = scope.workspaceId;
  return {
    async clock() {
      const rows = await sql<{ now: Date }>`SELECT now() AS now`.execute(db);
      const now = rows.rows[0]?.now;
      if (!(now instanceof Date)) throw new DomainError('unreachable', 'now() returned no time');
      return now;
    },

    async unrolledDays(day) {
      checkDay(day);
      const rows = await sql<{ day: string }>`
        SELECT to_char(d::date::timestamp, 'YYYY-MM-DD') AS day
        FROM generate_series(${day}::date - ${HISTORY_DAYS}::int, ${day}::date, interval '1 day') d
        WHERE NOT EXISTS (
          SELECT 1 FROM ai_spend_anomaly_days m WHERE m.workspace_id = ${ws} AND m.day = d::date)
        ORDER BY d`.execute(db);
      return rows.rows.map((r) => r.day);
    },

    async rollUp(day) {
      checkDay(day);
      // One day's rows only: GROUPING SETS rolls them up per workflow and run, per model and run,
      // and per workflow and model (for the top model), then per subject. Price ids number every
      // model's rows in one sequence, so a workflow takes its top model's newest id.
      await sql`
        WITH r AS (
          SELECT GROUPING(workflow_id, model_returned, run_id) AS g, workflow_id,
                 model_returned, run_id, sum(cost) AS cost, count(*) AS calls,
                 sum(tokens) AS tokens, count(*) FILTER (WHERE call_no > 1) AS later_calls,
                 count(*) FILTER (WHERE fallback) AS fallback_calls, max(price_id) AS price_id
          FROM (
            SELECT workflow_id, model_returned, run_id, call_no, price_id,
                   model_requested <> model_returned AS fallback,
                   prompt_tokens::bigint + completion_tokens AS tokens,
                   coalesce(cost_micros, 0) AS cost
            FROM ai_cost_ledger
            WHERE created_at >= ${day}::date::timestamp AT TIME ZONE 'UTC'
              AND created_at < (${day}::date + 1)::timestamp AT TIME ZONE 'UTC'
              AND workspace_id = ${ws}
          ) l
          GROUP BY GROUPING SETS ((workflow_id, run_id), (model_returned, run_id),
                                  (workflow_id, model_returned))
        ), top AS (
          SELECT DISTINCT ON (workflow_id) workflow_id, model_returned, price_id
          FROM r WHERE g = 1
          ORDER BY workflow_id, calls DESC, model_returned COLLATE "C"
        ), s AS (
          SELECT CASE g WHEN 2 THEN 'workflow' ELSE 'model' END AS kind,
                 CASE g WHEN 2 THEN workflow_id ELSE model_returned END AS subject,
                 sum(cost) AS cost, count(*) AS runs, sum(calls) AS calls, sum(tokens) AS tokens,
                 sum(later_calls) AS later_calls, sum(fallback_calls) AS fallback_calls,
                 max(price_id) AS price_id
          FROM r WHERE g IN (2, 4)
          GROUP BY 1, 2
        )
        INSERT INTO ai_spend_daily (workspace_id, day, subject_kind, subject, cost_micros, runs,
          calls, tokens, later_calls, fallback_calls, newest_price_id, top_model)
        SELECT ${ws}, ${day}::date, s.kind, s.subject, s.cost, s.runs, s.calls, s.tokens,
               s.later_calls, s.fallback_calls,
               CASE s.kind WHEN 'workflow' THEN top.price_id ELSE s.price_id END,
               coalesce(top.model_returned, s.subject)
        FROM s LEFT JOIN top ON s.kind = 'workflow' AND top.workflow_id = s.subject
        ON CONFLICT DO NOTHING`.execute(db);
      await sql`
        INSERT INTO ai_spend_anomaly_days (workspace_id, day) VALUES (${ws}, ${day}::date)
        ON CONFLICT DO NOTHING`.execute(db);
      await sql`
        DELETE FROM ai_spend_daily
        WHERE workspace_id = ${ws} AND day < ${day}::date - ${KEEP_DAYS}::int`.execute(db);
    },

    async dailyMetrics({ day, floorMicros, maxSubjects }) {
      checkDay(day);
      if (!Number.isSafeInteger(maxSubjects) || maxSubjects < 1) {
        throw new DomainError('invalid_argument', 'maxSubjects must be a positive integer');
      }
      const rows = await sql<{
        kind: AnomalySubjectKind;
        subject: string;
        day: string;
        cost: string;
        runs: number;
        calls: number;
        tokens: string;
        later_calls: number;
        fallback_calls: number;
        price_id: string | null;
        top_model: string;
      }>`
        WITH cand AS (
          SELECT subject_kind, subject FROM ai_spend_daily
          WHERE workspace_id = ${ws} AND day = ${day}::date
            AND cost_micros >= ${floorMicros.toString()}::bigint
          ORDER BY cost_micros DESC, subject_kind, subject COLLATE "C"
          LIMIT ${maxSubjects}
        )
        SELECT d.subject_kind AS kind, d.subject, to_char(d.day::timestamp, 'YYYY-MM-DD') AS day,
               d.cost_micros::text AS cost, d.runs, d.calls, d.tokens::text AS tokens,
               d.later_calls, d.fallback_calls, d.newest_price_id::text AS price_id,
               d.top_model
        FROM cand
        JOIN ai_spend_daily d ON d.workspace_id = ${ws} AND d.subject_kind = cand.subject_kind
          AND d.subject = cand.subject
          AND d.day BETWEEN ${day}::date - ${HISTORY_DAYS}::int AND ${day}::date
        ORDER BY d.subject_kind, d.subject COLLATE "C", d.day`.execute(db);
      const out: { kind: AnomalySubjectKind; subject: string; days: AnomalyDayMetrics[] }[] = [];
      for (const r of rows.rows) {
        const last = out.at(-1);
        const d: AnomalyDayMetrics = {
          day: r.day,
          costMicros: r.cost,
          runs: r.runs,
          calls: r.calls,
          tokens: Number(r.tokens),
          laterCalls: r.later_calls,
          fallbackCalls: r.fallback_calls,
          newestPriceId: r.price_id === null ? null : Number(r.price_id),
          topModel: r.top_model,
        };
        if (last !== undefined && last.kind === r.kind && last.subject === r.subject)
          last.days.push(d);
        else out.push({ kind: r.kind, subject: r.subject, days: [d] });
      }
      return out;
    },

    async judged(day) {
      const rows = await sql<{ one: number }>`
        SELECT 1 AS one FROM ai_spend_anomaly_days
        WHERE workspace_id = ${ws} AND day = ${day}::date AND judged_at IS NOT NULL`.execute(db);
      return rows.rows.length > 0;
    },

    async markJudged(day, flags) {
      // The row's lock makes a second sweep judging the same day wait, then match nothing.
      const rows = await sql<{ one: number }>`
        UPDATE ai_spend_anomaly_days SET judged_at = now(), flags = ${flags}
        WHERE workspace_id = ${ws} AND day = ${day}::date AND judged_at IS NULL
        RETURNING 1 AS one`.execute(db);
      return rows.rows.length > 0;
    },

    async record(flags) {
      if (flags.length === 0) return [];
      const values = flags.map(
        (f) =>
          sql`(${f.id}, ${ws}, ${f.kind}, ${f.subject}, ${f.day}::date, ${f.metric},
               ${f.valueMicros.toString()}::bigint, ${f.medianMicros.toString()}::bigint,
               ${f.score}::numeric, ${f.driver}, ${JSON.stringify(f.factors)}::jsonb)`,
      );
      const rows = await sql<AnomalyRow>`
        INSERT INTO ai_spend_anomalies
          (id, workspace_id, subject_kind, subject, day, metric, value_micros, median_micros,
           score, driver, factors)
        VALUES ${sql.join(values)}
        ON CONFLICT ON CONSTRAINT ai_spend_anomalies_once DO NOTHING
        RETURNING ${COLUMNS}`.execute(db);
      return rows.rows.map(toAnomaly);
    },

    async list(limit) {
      const rows = await sql<AnomalyRow>`
        SELECT ${COLUMNS} FROM ai_spend_anomalies
        WHERE workspace_id = ${ws}
        ORDER BY acknowledged_at IS NOT NULL, day DESC, score DESC, id
        LIMIT ${limit}`.execute(db);
      return rows.rows.map(toAnomaly);
    },

    async acknowledge(id, by) {
      const done = await sql<AnomalyRow>`
        UPDATE ai_spend_anomalies SET acknowledged_at = now(), acknowledged_by = ${by}
        WHERE id = ${id} AND workspace_id = ${ws} AND acknowledged_at IS NULL
        RETURNING ${COLUMNS}`.execute(db);
      const row = done.rows[0];
      if (row !== undefined) return { kind: 'acknowledged', anomaly: toAnomaly(row) };
      const seen = await sql<AnomalyRow>`
        SELECT ${COLUMNS} FROM ai_spend_anomalies WHERE id = ${id} AND workspace_id = ${ws}`.execute(
        db,
      );
      const prior = seen.rows[0];
      return prior === undefined
        ? { kind: 'not_found' }
        : { kind: 'already', anomaly: toAnomaly(prior) };
    },
  };
}
