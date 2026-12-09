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

/** One declared enum value of an ai node's output field, on the judged day and the days before. */
export interface AiEnumValueDays {
  readonly workflowId: string;
  readonly nodeId: string;
  readonly field: string;
  /** The value as JSON text. */
  readonly value: string;
  readonly count: number;
  readonly baselineCount: number;
}

export interface NewAiEnumDrift {
  readonly id: string;
  readonly workflowId: string;
  readonly nodeId: string;
  readonly day: string;
  readonly field: string;
  readonly value: string;
  readonly count: number;
  readonly total: number;
  readonly baselineCount: number;
  readonly baselineTotal: number;
}

export interface AiEnumDrift extends NewAiEnumDrift {
  readonly seq: string;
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
  /** The days in [day - baselineDays, day] whose enum answers aren't rolled up yet. */
  unrolledEnumDays(day: string, baselineDays: number): Promise<readonly string[]>;
  /** Like rollUp, for the declared enum answers of one closed day, under its own mark. */
  rollUpEnums(day: string): Promise<boolean>;
  /**
   * Every declared enum value succeeded ai steps answered, per workflow, node and field, on runs
   * created on `day` or the `baselineDays` days before it: rolled days from the rollup.
   */
  enumDays(day: string, baselineDays: number): Promise<readonly AiEnumValueDays[]>;
  /** Records enum flags not yet recorded and returns only those. */
  recordEnum(flags: readonly NewAiEnumDrift[]): Promise<readonly AiEnumDrift[]>;
  /** Marks the day judged; false when another sweep got there first. */
  markJudged(day: string, flags: number): Promise<boolean>;
  /** Records flags not yet recorded and returns only those. */
  record(flags: readonly NewAiDrift[]): Promise<readonly AiDrift[]>;
  /** Each node's newest flag of one workflow on or after `sinceDay`. */
  newestFor(workflowId: string, sinceDay: string): Promise<readonly AiDrift[]>;
}

interface EnumDriftRow {
  id: string;
  seq: string;
  workflow_id: string;
  node_id: string;
  day: string;
  field: string;
  value: string;
  count: number;
  total: number;
  baseline_count: number;
  baseline_total: number;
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

/**
 * The declared enum answers of succeeded ai steps on runs in [since, stop) (D-1930). Each run's
 * snapshot is unpacked once into its ai nodes' enum fields; a step's top-level scalar answer
 * counts when it equals one of its run's declared values, and is stored as that declared value's
 * JSON text, so 1 and 1.0 count as one. Shapes that aren't arrays or objects count nothing.
 * `extra` filters the runs (the live read leaves out rolled days).
 */
const enumAnswers = (ws: string, since: unknown, stop: unknown, extra: unknown) => sql`
  WITH day_runs AS (
    SELECT r.id, r.workflow_id, r.created_at, r.definition_snapshot -> 'nodes' AS nodes
    FROM runs r
    WHERE r.workspace_id = ${ws} AND r.created_at >= ${since} AND r.created_at < ${stop} ${extra}),
  fields AS (
    SELECT DISTINCT ON (dr.id, n.value ->> 'id', p.key)
           dr.id AS run_id, dr.workflow_id, dr.created_at, n.value ->> 'id' AS node_id,
           p.key AS field, p.value -> 'enum' AS declared
    FROM day_runs dr
    CROSS JOIN LATERAL jsonb_array_elements(
      CASE WHEN jsonb_typeof(dr.nodes) = 'array' THEN dr.nodes ELSE '[]'::jsonb END) n
    CROSS JOIN LATERAL jsonb_each(
      CASE WHEN jsonb_typeof(n.value -> 'params' -> 'output_schema' -> 'properties') = 'object'
           THEN n.value -> 'params' -> 'output_schema' -> 'properties' ELSE '{}'::jsonb END) p
    WHERE n.value ->> 'type' = 'ai' AND jsonb_typeof(n.value -> 'id') = 'string'
      AND p.key <> '' AND jsonb_typeof(p.value -> 'enum') = 'array'
    ORDER BY dr.id, n.value ->> 'id', p.key)
  SELECT f.workflow_id, f.node_id, f.field, m.value AS value, f.created_at
  FROM fields f
  JOIN steps s ON s.run_id = f.run_id AND s.workspace_id = ${ws} AND s.node_id = f.node_id
  CROSS JOIN LATERAL (
    SELECT e::text AS value FROM jsonb_array_elements(f.declared) e
    WHERE jsonb_typeof(e) IN ('string', 'number', 'boolean', 'null')
      AND e = s.output -> f.field
    LIMIT 1) m
  WHERE s.node_type = 'ai' AND s.status = 'succeeded' AND jsonb_typeof(s.output) = 'object'
    AND char_length(m.value) <= 200`;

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
          ON CONFLICT DO NOTHING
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

    async unrolledEnumDays(day, baselineDays) {
      const rows = await sql<{ day: string }>`
        SELECT to_char(d::date::timestamp, 'YYYY-MM-DD') AS day
        FROM generate_series(${day}::date - ${baselineDays}::int, ${day}::date, interval '1 day') d
        WHERE NOT EXISTS (
          SELECT 1 FROM ai_enum_daily_days m WHERE m.workspace_id = ${ws} AND m.day = d::date)
        ORDER BY d`.execute(db);
      return rows.rows.map((r) => r.day);
    },

    async rollUpEnums(day) {
      // Its own statement and mark, apart from the step rollup, so a heavy enum count can only
      // stall itself (D-1930). The same closed-day rule; the mark goes in first.
      const start = sql`(${day}::date)::timestamp AT TIME ZONE 'UTC'`;
      const stop = sql`(${day}::date + 1)::timestamp AT TIME ZONE 'UTC'`;
      const rows = await sql<{ one: number }>`
        WITH ready AS (
          SELECT 1 WHERE now() >= ${stop} + interval '1 minute'
            AND NOT EXISTS (
              SELECT 1 FROM runs r
              WHERE r.workspace_id = ${ws} AND r.created_at >= ${start} AND r.created_at < ${stop}
                AND r.status NOT IN ('succeeded', 'failed', 'cancelled'))),
        mark AS (
          INSERT INTO ai_enum_daily_days (workspace_id, day)
          SELECT ${ws}, ${day}::date FROM ready
          ON CONFLICT DO NOTHING
          RETURNING 1 AS one),
        a AS (${enumAnswers(ws, start, stop, sql``)}),
        counted AS (
          INSERT INTO ai_enum_daily (workspace_id, day, workflow_id, node_id, field, value, count)
          SELECT ${ws}, ${day}::date, workflow_id, node_id, field, value, count(*)
          FROM a WHERE EXISTS (SELECT 1 FROM mark)
          GROUP BY workflow_id, node_id, field, value
          ON CONFLICT DO NOTHING
          RETURNING 1)
        SELECT one FROM mark`.execute(db);
      await sql`
        DELETE FROM ai_enum_daily
        WHERE workspace_id = ${ws} AND day < ${day}::date - ${KEEP_DAYS}::int`.execute(db);
      return rows.rows.length > 0;
    },

    async enumDays(day, baselineDays) {
      await sql`SET LOCAL transaction_read_only = on`.execute(db);
      const since = sql`(${day}::date - ${baselineDays}::int)::timestamp AT TIME ZONE 'UTC'`;
      const start = sql`(${day}::date)::timestamp AT TIME ZONE 'UTC'`;
      const stop = sql`(${day}::date + 1)::timestamp AT TIME ZONE 'UTC'`;
      const unrolled = sql`AND NOT EXISTS (
        SELECT 1 FROM ai_enum_daily_days m
        WHERE m.workspace_id = ${ws} AND m.day = (r.created_at AT TIME ZONE 'UTC')::date)`;
      const rows = await sql<{
        workflow_id: string;
        node_id: string;
        field: string;
        value: string;
        count: string;
        baseline_count: string;
      }>`
        WITH a AS (${enumAnswers(ws, since, stop, unrolled)}),
        live AS (
          SELECT workflow_id, node_id, field, value, created_at >= ${start} AS judged_day,
                 count(*) AS count
          FROM a GROUP BY 1, 2, 3, 4, 5),
        rolled AS (
          SELECT workflow_id, node_id, field, value, day = ${day}::date AS judged_day,
                 count::bigint AS count
          FROM ai_enum_daily
          WHERE workspace_id = ${ws}
            AND day BETWEEN ${day}::date - ${baselineDays}::int AND ${day}::date),
        e AS (SELECT * FROM live UNION ALL SELECT * FROM rolled)
        SELECT workflow_id, node_id, field, value,
               coalesce(sum(count) FILTER (WHERE judged_day), 0) AS count,
               coalesce(sum(count) FILTER (WHERE NOT judged_day), 0) AS baseline_count
        FROM e GROUP BY workflow_id, node_id, field, value
        ORDER BY workflow_id, node_id, field, value COLLATE "C"`.execute(db);
      return rows.rows.map((r) => ({
        workflowId: r.workflow_id,
        nodeId: r.node_id,
        field: r.field,
        value: r.value,
        count: toSafeInt(r.count, 'count'),
        baselineCount: toSafeInt(r.baseline_count, 'baseline_count'),
      }));
    },

    async recordEnum(flags) {
      if (flags.length === 0) return [];
      const values = flags.map(
        (f) =>
          sql`(${f.id}, ${ws}, ${f.workflowId}, ${f.nodeId}, ${f.day}::date, ${f.field}, ${f.value},
               ${f.count}, ${f.total}, ${f.baselineCount}, ${f.baselineTotal})`,
      );
      const rows = await sql<EnumDriftRow>`
        INSERT INTO ai_enum_drifts
          (id, workspace_id, workflow_id, node_id, day, field, value, count, total,
           baseline_count, baseline_total)
        VALUES ${sql.join(values)}
        ON CONFLICT ON CONSTRAINT ai_enum_drifts_once DO NOTHING
        RETURNING id, seq::text AS seq, workflow_id, node_id,
          to_char(day::timestamp, 'YYYY-MM-DD') AS day, field, value, count, total,
          baseline_count, baseline_total`.execute(db);
      return rows.rows.map((r) => ({
        id: r.id,
        seq: r.seq,
        workflowId: r.workflow_id,
        nodeId: r.node_id,
        day: r.day,
        field: r.field,
        value: r.value,
        count: r.count,
        total: r.total,
        baselineCount: r.baseline_count,
        baselineTotal: r.baseline_total,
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
