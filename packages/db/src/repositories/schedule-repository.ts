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
   * the cron or zone changed or the row is new, so republishing the same schedule doesn't move
   * an occurrence that is already due.
   */
  upsert(workflowId: string, spec: ScheduleSpec, nextFireAt: Date | null): Promise<void>;
  /** Publish of a definition whose trigger isn't `schedule` removes the row. */
  remove(workflowId: string): Promise<void>;
  /**
   * The earliest due, unpaused schedule of a published workflow, locked with SKIP LOCKED so
   * every replica can poll at once with no leader. Null when nothing is due.
   */
  claimDue(): Promise<DueSchedule | null>;
  /** After a claim, in its transaction: the next occurrence, and the fire time when it fired. */
  advance(workflowId: string, nextFireAt: Date | null, firedAt: Date | null): Promise<void>;
  /** Pause keeps the row; resume sets the next occurrence from now. False when there's no row. */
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
    async upsert(workflowId, spec, nextFireAt) {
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
              WHEN schedules.cron IS DISTINCT FROM excluded.cron
                OR schedules.timezone IS DISTINCT FROM excluded.timezone
              THEN excluded.next_fire_at ELSE schedules.next_fire_at END`,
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
         WHERE s.workspace_id = ${ws}
           AND s.paused_at IS NULL
           AND s.next_fire_at <= now()
           AND w.status = 'published'
           AND w.published_version IS NOT NULL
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
