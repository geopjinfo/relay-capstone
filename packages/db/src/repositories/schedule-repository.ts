import { sql, type Kysely } from 'kysely';
import type { Database } from '../schema/tables.js';
import { DEFAULT_SCOPE, type WorkspaceScope } from './tenancy.js';

export type ScheduleOverlap = 'skip' | 'allow';
export type ScheduleCatchUp = 'once' | 'none';

/** What a published `schedule` trigger asks for (REQ-233). */
export interface ScheduleSpec {
  readonly cron: string;
  readonly timezone: string;
  readonly overlap: ScheduleOverlap;
  readonly catchUp: ScheduleCatchUp;
}

export interface ScheduleRow extends ScheduleSpec {
  readonly workflowId: string;
  /** Null once the cron has no further occurrence. */
  readonly nextFireAt: Date | null;
  readonly pausedAt: Date | null;
  readonly lastFiredAt: Date | null;
}

/** A due schedule, locked by this transaction until it commits. */
export interface DueSchedule extends ScheduleRow {
  readonly nextFireAt: Date;
  /** The database's clock when it was claimed; every fire decision uses it. */
  readonly now: Date;
}

/** A published workflow's serving schedule trigger, its fields as the definition has them. */
export interface ServingSchedule {
  readonly workflowId: string;
  readonly cron: string;
  readonly timezone: string | null;
  readonly overlap: string | null;
  readonly catchUp: string | null;
}

/** The scheduled run before this occurrence, read without a lock (REQ-233 overlap). */
export interface PreviousScheduledRun {
  readonly runId: string;
  readonly status: string;
  readonly scheduledFor: Date;
}

export interface ScheduleRepository {
  /** The database clock, so every schedule time comes from one clock (SAD 9b). */
  now(): Promise<Date>;
  get(workflowId: string): Promise<ScheduleRow | null>;
  /**
   * Publish keeps the row in step with the serving version: inserts it, or updates the spec. The
   * caller passes `nextFireAt` computed from the new spec; it replaces the stored one only when
   * the cron or zone changed, the row is new, or `restart` is set, so republishing the same
   * schedule doesn't move an occurrence that is already due, while a workflow coming back from
   * draft doesn't catch up occurrences from while it was a draft.
   */
  upsert(
    workflowId: string,
    spec: ScheduleSpec,
    nextFireAt: Date | null,
    /** Start again from `nextFireAt` whatever is stored: the workflow was not published before. */
    restart: boolean,
  ): Promise<void>;
  /** Publish of a definition whose trigger isn't `schedule` removes the row. */
  remove(workflowId: string): Promise<void>;
  /** Every workflow with a schedule row, for the startup reconcile. */
  listWorkflowIds(): Promise<readonly string[]>;
  /**
   * The schedule triggers the published workflows serve now, read from their frozen versions:
   * what the rows should say. The startup reconcile compares the two, so a workflow published
   * before the table existed, or while RELAY_SCHEDULES was off, gets its row (REQ-233).
   */
  servingSchedules(): Promise<readonly ServingSchedule[]>;
  /** A refused-for-now or failed fire: leave the row alone until `seconds` from now. */
  deferRetry(workflowId: string, seconds: number): Promise<void>;
  /**
   * The earliest due, unpaused schedule of a published workflow, locked with SKIP LOCKED so
   * every replica can poll at once with no leader. Null when nothing is due.
   */
  claimDue(): Promise<DueSchedule | null>;
  /** After a claim, in its transaction: the next occurrence, and the fire time when it fired. */
  advance(workflowId: string, nextFireAt: Date | null, firedAt: Date | null): Promise<void>;
  /**
   * Pause keeps the row; resume sets the next occurrence from now. True only when it changed the
   * row: false for no row, a pause of a paused one, or a resume of a running one.
   */
  setPaused(workflowId: string, paused: boolean, nextFireAt?: Date | null): Promise<boolean>;
  /** The latest scheduled run of this workflow, a plain read: it never locks the run. */
  previousRun(workflowId: string): Promise<PreviousScheduledRun | null>;
}

function toRow(r: {
  workflow_id: string;
  cron: string;
  timezone: string;
  overlap: string;
  catch_up: string;
  next_fire_at: Date | null;
  paused_at: Date | null;
  last_fired_at: Date | null;
}): ScheduleRow {
  return {
    workflowId: r.workflow_id,
    cron: r.cron,
    timezone: r.timezone,
    overlap: r.overlap === 'allow' ? 'allow' : 'skip',
    catchUp: r.catch_up === 'none' ? 'none' : 'once',
    nextFireAt: r.next_fire_at,
    pausedAt: r.paused_at,
    lastFiredAt: r.last_fired_at,
  };
}

const COLUMNS = [
  'schedules.workflow_id',
  'schedules.cron',
  'schedules.timezone',
  'schedules.overlap',
  'schedules.catch_up',
  'schedules.next_fire_at',
  'schedules.paused_at',
  'schedules.last_fired_at',
] as const;

/** The api's store for schedules; scoped like every api repository. */
export function createScheduleRepository(
  db: Kysely<Database>,
  scope: WorkspaceScope = DEFAULT_SCOPE,
): ScheduleRepository {
  const ws = scope.workspaceId;
  return {
    async now() {
      const res = await sql<{ now: Date }>`SELECT now() AS now`.execute(db);
      const row = res.rows[0];
      if (row === undefined) throw new Error('SELECT now() returned no row');
      return row.now;
    },
    async get(workflowId) {
      const row = await db
        .selectFrom('schedules')
        .select(COLUMNS)
        .where('workspace_id', '=', ws)
        .where('workflow_id', '=', workflowId)
        .executeTakeFirst();
      return row === undefined ? null : toRow(row);
    },
    async upsert(workflowId, spec, nextFireAt, restart) {
      await db
        .insertInto('schedules')
        .values({
          workspace_id: ws,
          workflow_id: workflowId,
          cron: spec.cron,
          timezone: spec.timezone,
          overlap: spec.overlap,
          catch_up: spec.catchUp,
          next_fire_at: nextFireAt,
        })
        .onConflict((oc) =>
          oc.columns(['workspace_id', 'workflow_id']).doUpdateSet({
            cron: (eb) => eb.ref('excluded.cron'),
            timezone: (eb) => eb.ref('excluded.timezone'),
            overlap: (eb) => eb.ref('excluded.overlap'),
            catch_up: (eb) => eb.ref('excluded.catch_up'),
            next_fire_at: sql<Date | null>`CASE
              WHEN ${restart}::boolean
                OR schedules.cron IS DISTINCT FROM excluded.cron
                OR schedules.timezone IS DISTINCT FROM excluded.timezone
              THEN excluded.next_fire_at ELSE schedules.next_fire_at END`,
            retry_after: sql<Date | null>`CASE WHEN ${restart}::boolean THEN NULL
              ELSE schedules.retry_after END`,
            updated_at: sql<Date>`now()`,
          }),
        )
        .execute();
    },
    async remove(workflowId) {
      await db
        .deleteFrom('schedules')
        .where('workspace_id', '=', ws)
        .where('workflow_id', '=', workflowId)
        .execute();
    },
    async listWorkflowIds() {
      const rows = await db
        .selectFrom('schedules')
        .select('workflow_id')
        .where('workspace_id', '=', ws)
        .execute();
      return rows.map((r) => r.workflow_id);
    },
    async servingSchedules() {
      const res = await sql<{
        workflow_id: string;
        cron: string | null;
        timezone: string | null;
        overlap: string | null;
        catch_up: string | null;
      }>`
        SELECT w.id AS workflow_id,
               v.definition #>> '{trigger,cron}' AS cron,
               v.definition #>> '{trigger,timezone}' AS timezone,
               v.definition #>> '{trigger,overlap}' AS overlap,
               v.definition #>> '{trigger,catch_up}' AS catch_up
          FROM workflows w
          JOIN workflow_versions v
            ON v.workspace_id = w.workspace_id AND v.workflow_id = w.id
           AND v.version = w.published_version
         WHERE w.workspace_id = ${ws}
           AND w.status = 'published'
           AND v.definition #>> '{trigger,type}' = 'schedule'`.execute(db);
      return res.rows.flatMap((r) =>
        r.cron === null
          ? []
          : [
              {
                workflowId: r.workflow_id,
                cron: r.cron,
                timezone: r.timezone,
                overlap: r.overlap,
                catchUp: r.catch_up,
              },
            ],
      );
    },
    async deferRetry(workflowId, seconds) {
      await db
        .updateTable('schedules')
        .set({
          retry_after: sql<Date>`now() + make_interval(secs => ${seconds})`,
          updated_at: sql<Date>`now()`,
        })
        .where('workspace_id', '=', ws)
        .where('workflow_id', '=', workflowId)
        .execute();
    },
    async claimDue() {
      const res = await sql<{
        workflow_id: string;
        cron: string;
        timezone: string;
        overlap: string;
        catch_up: string;
        next_fire_at: Date;
        paused_at: Date | null;
        last_fired_at: Date | null;
        now: Date;
      }>`
        SELECT s.workflow_id, s.cron, s.timezone, s.overlap, s.catch_up, s.next_fire_at,
               s.paused_at, s.last_fired_at, now() AS now
          FROM schedules s
          JOIN workflows w ON w.id = s.workflow_id AND w.workspace_id = s.workspace_id
          -- Only while the serving version still is a schedule: a row left from before a
          -- publish with RELAY_SCHEDULES off is never fired (the startup reconcile removes it).
          JOIN workflow_versions v
            ON v.workspace_id = w.workspace_id AND v.workflow_id = w.id
           AND v.version = w.published_version
         WHERE s.workspace_id = ${ws}
           AND s.paused_at IS NULL
           AND s.next_fire_at <= now()
           AND (s.retry_after IS NULL OR s.retry_after <= now())
           AND w.status = 'published'
           AND v.definition #>> '{trigger,type}' = 'schedule'
         ORDER BY s.next_fire_at
         LIMIT 1
           FOR UPDATE OF s SKIP LOCKED`.execute(db);
      const r = res.rows[0];
      if (r === undefined) return null;
      return { ...toRow(r), nextFireAt: r.next_fire_at, now: r.now };
    },
    async advance(workflowId, nextFireAt, firedAt) {
      await db
        .updateTable('schedules')
        .set({
          next_fire_at: nextFireAt,
          retry_after: null,
          ...(firedAt === null ? {} : { last_fired_at: firedAt }),
          updated_at: sql<Date>`now()`,
        })
        .where('workspace_id', '=', ws)
        .where('workflow_id', '=', workflowId)
        .execute();
    },
    async setPaused(workflowId, paused, nextFireAt) {
      const res = await db
        .updateTable('schedules')
        .set({
          paused_at: paused ? sql<Date>`coalesce(paused_at, now())` : null,
          ...(nextFireAt === undefined ? {} : { next_fire_at: nextFireAt }),
          updated_at: sql<Date>`now()`,
        })
        .where('workspace_id', '=', ws)
        .where('workflow_id', '=', workflowId)
        .where('paused_at', paused ? 'is' : 'is not', null)
        .executeTakeFirst();
      return res.numUpdatedRows > 0n;
    },
    async previousRun(workflowId) {
      const row = await db
        .selectFrom('runs')
        .select(['id', 'status', 'scheduled_for'])
        .where('workspace_id', '=', ws)
        .where('workflow_id', '=', workflowId)
        .where('scheduled_for', 'is not', null)
        .orderBy('scheduled_for', 'desc')
        .limit(1)
        .executeTakeFirst();
      if (row?.scheduled_for == null) return null;
      return { runId: row.id, status: row.status, scheduledFor: row.scheduled_for };
    },
  };
}
