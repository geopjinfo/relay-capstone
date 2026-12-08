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
  /** Each candidate subject's days in [day - 28, day], from one read-only statement. */
  dailyMetrics(query: AnomalyMetricsQuery): Promise<readonly AnomalySubjectDays[]>;
  /** Inserts the flags not yet recorded; returns only the ones this call inserted. */
  record(flags: readonly NewSpendAnomaly[]): Promise<readonly SpendAnomaly[]>;
  /** Open flags first, then the newest day; at most `limit`. */
  list(limit: number): Promise<readonly SpendAnomaly[]>;
  acknowledge(id: string, by: string): Promise<AcknowledgeOutcome>;
}

const DAY = /^\d{4}-\d{2}-\d{2}$/;
const HISTORY_DAYS = 28;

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
    async dailyMetrics({ day, floorMicros, maxSubjects }) {
      if (!DAY.test(day) || Number.isNaN(Date.parse(`${day}T00:00:00Z`))) {
        throw new DomainError('invalid_argument', `not a UTC day: ${day}`);
      }
      if (!Number.isSafeInteger(maxSubjects) || maxSubjects < 1) {
        throw new DomainError('invalid_argument', 'maxSubjects must be a positive integer');
      }
      await sql`SET LOCAL transaction_read_only = on`.execute(db);
      // Candidates are picked on the judged day alone, then their whole window is read. The two
      // joins are separate so each hashes on its own key (D-1501's lesson).
      const rows = await sql<{
        kind: AnomalySubjectKind;
        subject: string;
        day: string;
        cost: string;
        runs: number;
        calls: number;
        tokens: string;
        later_calls: number;
        top_model: string;
      }>`
        WITH l AS (
          SELECT workflow_id, model_returned, run_id, call_no,
                 prompt_tokens::bigint + completion_tokens AS tokens,
                 coalesce(cost_micros, 0) AS cost, (created_at AT TIME ZONE 'UTC')::date AS day
          FROM ai_cost_ledger
          WHERE created_at >= (${day}::date - ${HISTORY_DAYS}::int)::timestamp AT TIME ZONE 'UTC'
            AND created_at < (${day}::date + 1)::timestamp AT TIME ZONE 'UTC'
            AND workspace_id = ${ws}
        ), cand AS (
          SELECT kind, subject FROM (
            SELECT 'workflow' AS kind, workflow_id AS subject, sum(cost) AS c
            FROM l WHERE day = ${day}::date GROUP BY workflow_id
            UNION ALL
            SELECT 'model', model_returned, sum(cost)
            FROM l WHERE day = ${day}::date GROUP BY model_returned
          ) t
          WHERE c >= ${floorMicros.toString()}::bigint
          ORDER BY c DESC, kind, subject COLLATE "C"
          LIMIT ${maxSubjects}
        ), joined AS (
          SELECT c.kind, c.subject, l.* FROM cand c JOIN l ON l.workflow_id = c.subject
          WHERE c.kind = 'workflow'
          UNION ALL
          SELECT c.kind, c.subject, l.* FROM cand c JOIN l ON l.model_returned = c.subject
          WHERE c.kind = 'model'
        )
        SELECT kind, subject, to_char(day::timestamp, 'YYYY-MM-DD') AS day,
               sum(cost)::text AS cost, count(DISTINCT run_id)::int AS runs, count(*)::int AS calls,
               sum(tokens)::text AS tokens, (count(*) FILTER (WHERE call_no > 1))::int AS later_calls,
               mode() WITHIN GROUP (ORDER BY model_returned COLLATE "C") AS top_model
        FROM joined
        GROUP BY kind, subject, day
        ORDER BY kind, subject COLLATE "C", day`.execute(db);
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
          topModel: r.top_model,
        };
        if (last !== undefined && last.kind === r.kind && last.subject === r.subject)
          last.days.push(d);
        else out.push({ kind: r.kind, subject: r.subject, days: [d] });
      }
      return out;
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
