import { sql, type Kysely } from 'kysely';
import type { Database } from '../schema/tables.js';
import { DEFAULT_SCOPE, type WorkspaceScope } from './tenancy.js';

/** A suite's cron schedule (REQ-500 part two). */
export interface EvalScheduleRow {
  readonly suiteName: string;
  readonly cron: string;
  readonly timezone: string;
  readonly nextFireAt: Date | null;
  readonly pausedAt: Date | null;
  readonly lastFiredAt: Date | null;
  readonly lastRunId: string | null;
  readonly createdBy: string | null;
  readonly updatedAt: Date;
}

/** The api's side of eval schedules; the worker fires them (eval-work-repository). */
export interface EvalScheduleRepository {
  /** The database clock, so the next occurrence and the fire both read one clock. */
  now(): Promise<Date>;
  get(suiteName: string): Promise<EvalScheduleRow | null>;
  /**
   * Inserts or replaces the schedule. `nextFireAt` is always the one passed: a save starts the
   * schedule again from now, so a changed cron never fires a stale occurrence. True when new.
   */
  put(
    suiteName: string,
    spec: { readonly cron: string; readonly timezone: string; readonly paused: boolean },
    nextFireAt: Date | null,
    by: string | null,
  ): Promise<{ readonly row: EvalScheduleRow; readonly created: boolean }>;
  /** False when there was none. */
  remove(suiteName: string): Promise<boolean>;
}

const COLUMNS = [
  'suite_name',
  'cron',
  'timezone',
  'next_fire_at',
  'paused_at',
  'last_fired_at',
  'last_run_id',
  'created_by',
  'updated_at',
] as const;

const toRow = (r: {
  suite_name: string;
  cron: string;
  timezone: string;
  next_fire_at: Date | null;
  paused_at: Date | null;
  last_fired_at: Date | null;
  last_run_id: string | null;
  created_by: string | null;
  updated_at: Date;
}): EvalScheduleRow => ({
  suiteName: r.suite_name,
  cron: r.cron,
  timezone: r.timezone,
  nextFireAt: r.next_fire_at,
  pausedAt: r.paused_at,
  lastFiredAt: r.last_fired_at,
  lastRunId: r.last_run_id,
  createdBy: r.created_by,
  updatedAt: r.updated_at,
});

export function createEvalScheduleRepository(
  db: Kysely<Database>,
  scope: WorkspaceScope = DEFAULT_SCOPE,
): EvalScheduleRepository {
  const ws = scope.workspaceId;
  return {
    async now() {
      const res = await sql<{ now: Date }>`SELECT now() AS now`.execute(db);
      const row = res.rows[0];
      if (row === undefined) throw new Error('SELECT now() returned no row');
      return row.now;
    },

    async get(suiteName) {
      const row = await db
        .selectFrom('eval_schedules')
        .select(COLUMNS)
        .where('workspace_id', '=', ws)
        .where('suite_name', '=', suiteName)
        .executeTakeFirst();
      return row === undefined ? null : toRow(row);
    },

    async put(suiteName, spec, nextFireAt, by) {
      const paused = spec.paused ? sql<Date>`coalesce(eval_schedules.paused_at, now())` : null;
      const row = await db
        .insertInto('eval_schedules')
        .values({
          workspace_id: ws,
          suite_name: suiteName,
          cron: spec.cron,
          timezone: spec.timezone,
          next_fire_at: nextFireAt,
          paused_at: spec.paused ? sql<Date>`now()` : null,
          created_by: by,
        })
        .onConflict((oc) =>
          oc.columns(['workspace_id', 'suite_name']).doUpdateSet({
            cron: (eb) => eb.ref('excluded.cron'),
            timezone: (eb) => eb.ref('excluded.timezone'),
            next_fire_at: (eb) => eb.ref('excluded.next_fire_at'),
            paused_at: paused,
            updated_at: sql<Date>`now()`,
          }),
        )
        // xmax is 0 only on a row this statement inserted.
        .returning([...COLUMNS, sql<boolean>`(xmax = 0)`.as('created')])
        .executeTakeFirstOrThrow();
      return { row: toRow(row), created: row.created };
    },

    async remove(suiteName) {
      const res = await db
        .deleteFrom('eval_schedules')
        .where('workspace_id', '=', ws)
        .where('suite_name', '=', suiteName)
        .executeTakeFirst();
      return res.numDeletedRows > 0n;
    },
  };
}
