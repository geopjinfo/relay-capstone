import { sql, type Kysely } from 'kysely';
import { DomainError } from '@relay/engine';
import type { Database } from '../schema/tables.js';
import { REPAIRED } from './ai-health-repository.js';
import { toSafeInt } from './lease-guard.js';
import type { WorkspaceScope } from './tenancy.js';

/** Rollups are kept a week past the 8 days a judgement reads, then deleted. */
const KEEP_DAYS = 14;

/** One ai node's ended steps on the judged day and the 7 days before (REQ-376 part two). */
export interface AiNodeDays {
  readonly workflowId: string;
  readonly nodeId: string;
  readonly steps: number;
  /** Repaired or schema-failed steps that day. */
  readonly troubled: number;
  readonly baselineSteps: number;
  readonly baselineTroubled: number;
}

export interface NewAiDrift extends AiNodeDays {
  readonly id: string;
  /** YYYY-MM-DD, UTC. */
  readonly day: string;
}

export interface AiDrift extends NewAiDrift {
  /** Text, so a bigint never loses digits; the delivery event id is built from it. */
  readonly seq: string;
}

export interface AiDriftRepository {
  /** Whether a sweep has already judged this UTC day for the workspace. */
  judged(day: string): Promise<boolean>;
  /** The days in [day - baselineDays, day] not rolled up yet, oldest first. */
  unrolledDays(day: string, baselineDays: number): Promise<readonly string[]>;
  /** The database's clock, which stamps runs' created_at. */
  clock(): Promise<Date>;
  /**
   * Rolls one closed UTC day up per workflow and ai node and marks it, then drops rollups past the
   * kept window. True when this call rolled it; false when the day isn't closed yet (a run created
   * on it is still open) or was already rolled.
   */
  rollUp(day: string): Promise<boolean>;
  /**
   * Every workflow and ai node with an ended step on a run created on `day` or the `baselineDays`
   * days before it, counted per side: rolled days from the rollup, the rest from the steps.
   */
  nodeDays(day: string, baselineDays: number): Promise<readonly AiNodeDays[]>;
  /** Marks the day judged; false when another sweep got there first. */
  markJudged(day: string, flags: number): Promise<boolean>;
  /** Records flags not yet recorded and returns only those. */
  record(flags: readonly NewAiDrift[]): Promise<readonly AiDrift[]>;
  /** Each node's newest flag of one workflow on or after `sinceDay`. */
  newestFor(workflowId: string, sinceDay: string): Promise<readonly AiDrift[]>;
}

interface DriftRow {
  id: string;
  seq: string;
  workflow_id: string;
  node_id: string;
  day: string;
  steps: number;
  troubled: number;
  baseline_steps: number;
  baseline_troubled: number;
}

const COLUMNS = sql`id, seq::text AS seq, workflow_id, node_id,
  to_char(day::timestamp, 'YYYY-MM-DD') AS day, steps, troubled, baseline_steps, baseline_troubled`;

const toDrift = (r: DriftRow): AiDrift => ({
  id: r.id,
  seq: r.seq,
  workflowId: r.workflow_id,
  nodeId: r.node_id,
  day: r.day,
  steps: r.steps,
  troubled: r.troubled,
  baselineSteps: r.baseline_steps,
  baselineTroubled: r.baseline_troubled,
});

export function createAiDriftRepository(
  db: Kysely<Database>,
  scope: WorkspaceScope,
): AiDriftRepository {
  const ws = scope.workspaceId;
  return {
    async judged(day) {
      const rows = await sql<{ one: number }>`
        SELECT 1 AS one FROM ai_health_drift_days
        WHERE workspace_id = ${ws} AND day = ${day}::date`.execute(db);
      return rows.rows.length > 0;
    },

    async unrolledDays(day, baselineDays) {
      const rows = await sql<{ day: string }>`
        SELECT to_char(d::date::timestamp, 'YYYY-MM-DD') AS day
        FROM generate_series(${day}::date - ${baselineDays}::int, ${day}::date, interval '1 day') d
        WHERE NOT EXISTS (
          SELECT 1 FROM ai_health_daily_days m WHERE m.workspace_id = ${ws} AND m.day = d::date)
        ORDER BY d`.execute(db);
      return rows.rows.map((r) => r.day);
    },

    async clock() {
      const rows = await sql<{ now: Date }>`SELECT now() AS now`.execute(db);
      const now = rows.rows[0]?.now;
      if (!(now instanceof Date)) throw new DomainError('unreachable', 'now() returned no time');
      return now;
    },

    async rollUp(day) {
      // A day is closed once it ended a minute ago by the database's clock and every run created
      // on it has finished: a finished run's steps never change, so its counts are final (D-1886).
      // The mark goes in first; a second api rolling the same day waits on it, then adds nothing.
      const rows = await sql<{ one: number }>`
        WITH d AS (
          SELECT (${day}::date)::timestamp AT TIME ZONE 'UTC' AS start,
                 (${day}::date + 1)::timestamp AT TIME ZONE 'UTC' AS stop),
        ready AS (
          SELECT 1 FROM d
          WHERE now() >= d.stop + interval '1 minute'
            AND NOT EXISTS (
              SELECT 1 FROM runs r
              WHERE r.workspace_id = ${ws} AND r.created_at >= d.start AND r.created_at < d.stop
                AND r.status NOT IN ('succeeded', 'failed', 'cancelled'))),
        mark AS (
          INSERT INTO ai_health_daily_days (workspace_id, day)
          SELECT ${ws}, ${day}::date FROM ready
          ON CONFLICT DO NOTHING
          RETURNING 1 AS one),
        counted AS (
          INSERT INTO ai_health_daily (workspace_id, day, workflow_id, node_id, steps, troubled)
          SELECT ${ws}, ${day}::date, r.workflow_id, s.node_id, count(*),
                 count(*) FILTER (WHERE
                   (s.status = 'failed' AND s.error ->> 'code' = 'ai_output_invalid')
                   OR (s.status = 'succeeded' AND ${REPAIRED}))
          FROM d
          JOIN runs r ON r.created_at >= d.start AND r.created_at < d.stop
          JOIN steps s ON s.run_id = r.id AND s.workspace_id = r.workspace_id
          WHERE EXISTS (SELECT 1 FROM mark) AND r.workspace_id = ${ws}
            AND s.node_type = 'ai' AND s.status IN ('succeeded', 'failed')
          GROUP BY r.workflow_id, s.node_id
          RETURNING 1)
        SELECT one FROM mark`.execute(db);
      await sql`
        DELETE FROM ai_health_daily
        WHERE workspace_id = ${ws} AND day < ${day}::date - ${KEEP_DAYS}::int`.execute(db);
      return rows.rows.length > 0;
    },

    async nodeDays(day, baselineDays) {
      // Read-only. Closed days come from the rollup; a day not rolled yet (a run created on it
      // is still open, or it just ended) is counted from its runs and steps, as before D-1886.
      await sql`SET LOCAL transaction_read_only = on`.execute(db);
      const rows = await sql<{
        workflow_id: string;
        node_id: string;
        steps: string;
        troubled: string;
        baseline_steps: string;
        baseline_troubled: string;
      }>`
        WITH d AS (
          SELECT (${day}::date)::timestamp AT TIME ZONE 'UTC' AS start,
                 (${day}::date + 1)::timestamp AT TIME ZONE 'UTC' AS stop,
                 (${day}::date - ${baselineDays}::int)::timestamp AT TIME ZONE 'UTC' AS since),
        live AS (
          SELECT r.workflow_id, s.node_id, r.created_at >= d.start AS judged_day,
                 count(*) AS steps,
                 count(*) FILTER (WHERE
                   (s.status = 'failed' AND s.error ->> 'code' = 'ai_output_invalid')
                   OR (s.status = 'succeeded' AND ${REPAIRED})) AS troubled
          FROM d
          JOIN runs r ON r.created_at >= d.since AND r.created_at < d.stop
          JOIN steps s ON s.run_id = r.id AND s.workspace_id = r.workspace_id
          WHERE r.workspace_id = ${ws}
            AND s.node_type = 'ai' AND s.status IN ('succeeded', 'failed')
            AND NOT EXISTS (
              SELECT 1 FROM ai_health_daily_days m
              WHERE m.workspace_id = ${ws}
                AND m.day = (r.created_at AT TIME ZONE 'UTC')::date)
          GROUP BY 1, 2, 3),
        rolled AS (
          SELECT workflow_id, node_id, day = ${day}::date AS judged_day,
                 steps::bigint AS steps, troubled::bigint AS troubled
          FROM ai_health_daily
          WHERE workspace_id = ${ws}
            AND day BETWEEN ${day}::date - ${baselineDays}::int AND ${day}::date),
        e AS (SELECT * FROM live UNION ALL SELECT * FROM rolled)
        SELECT workflow_id, node_id,
               coalesce(sum(steps) FILTER (WHERE judged_day), 0) AS steps,
               coalesce(sum(troubled) FILTER (WHERE judged_day), 0) AS troubled,
               coalesce(sum(steps) FILTER (WHERE NOT judged_day), 0) AS baseline_steps,
               coalesce(sum(troubled) FILTER (WHERE NOT judged_day), 0) AS baseline_troubled
        FROM e GROUP BY workflow_id, node_id
        ORDER BY workflow_id, node_id`.execute(db);
      return rows.rows.map((r) => ({
        workflowId: r.workflow_id,
        nodeId: r.node_id,
        steps: toSafeInt(r.steps, 'steps'),
        troubled: toSafeInt(r.troubled, 'troubled'),
        baselineSteps: toSafeInt(r.baseline_steps, 'baseline_steps'),
        baselineTroubled: toSafeInt(r.baseline_troubled, 'baseline_troubled'),
      }));
    },

    async markJudged(day, flags) {
      // A second sweep's insert waits on the first's uncommitted row, then conflicts.
      const rows = await sql<{ one: number }>`
        INSERT INTO ai_health_drift_days (workspace_id, day, flags)
        VALUES (${ws}, ${day}::date, ${flags})
        ON CONFLICT (workspace_id, day) DO NOTHING
        RETURNING 1 AS one`.execute(db);
      return rows.rows.length > 0;
    },

    async record(flags) {
      if (flags.length === 0) return [];
      const values = flags.map(
        (f) =>
          sql`(${f.id}, ${ws}, ${f.workflowId}, ${f.nodeId}, ${f.day}::date, ${f.steps},
               ${f.troubled}, ${f.baselineSteps}, ${f.baselineTroubled})`,
      );
      const rows = await sql<DriftRow>`
        INSERT INTO ai_health_drifts
          (id, workspace_id, workflow_id, node_id, day, steps, troubled, baseline_steps,
           baseline_troubled)
        VALUES ${sql.join(values)}
        ON CONFLICT ON CONSTRAINT ai_health_drifts_once DO NOTHING
        RETURNING ${COLUMNS}`.execute(db);
      return rows.rows.map(toDrift);
    },

    async newestFor(workflowId, sinceDay) {
      const rows = await sql<DriftRow>`
        SELECT DISTINCT ON (node_id) ${COLUMNS} FROM ai_health_drifts
        WHERE workspace_id = ${ws} AND workflow_id = ${workflowId} AND day >= ${sinceDay}::date
        ORDER BY node_id, day DESC`.execute(db);
      return rows.rows.map(toDrift);
    },
  };
}
