import { sql, type Kysely } from 'kysely';
import type { Database } from '../schema/tables.js';
import { toSafeInt } from './lease-guard.js';
import { DEFAULT_SCOPE, type WorkspaceScope } from './tenancy.js';

/** One workflow's intake hold (REQ-385). */
export interface IntakeHold {
  readonly heldAt: Date;
  readonly heldBy: string;
  readonly reason: string | null;
}

/** What an enqueue path learns under the workflow's KEY SHARE lock (D-1760 C1). */
export interface IntakeAdmission {
  /** False when the workflow isn't in this workspace. */
  readonly found: boolean;
  readonly held: boolean;
  /** Live held jobs of the workflow, counted no further than the cap; 0 when not held or uncapped. */
  readonly heldRuns: number;
}

/** A release batch: the run ids it selected, and how many of them it let go. */
export interface ReleaseBatch {
  readonly selected: number;
  readonly released: number;
}

export interface IntakeHoldRepository {
  /**
   * The enqueue gate, before any insert: takes FOR KEY SHARE on the workflow row, which waits
   * out a hold or release in progress and keeps one from starting until this transaction ends,
   * then reads the hold. With `cap`, counts the workflow's live held jobs up to it.
   */
  admission(workflowId: string, cap: number | null): Promise<IntakeAdmission>;
  /**
   * Hold and release's first statement: FOR UPDATE on the workflow row, which conflicts with
   * every enqueue's KEY SHARE. False when the workflow isn't in this workspace.
   */
  lockWorkflow(workflowId: string): Promise<boolean>;
  get(workflowId: string): Promise<IntakeHold | null>;
  /** Places the hold, keeping the first one when it already exists; returns the hold in force. */
  place(workflowId: string, heldBy: string, reason: string | null): Promise<IntakeHold>;
  /** Removes the hold; false when there was none. */
  remove(workflowId: string): Promise<boolean>;
  /**
   * Parks the workflow's never-started, never-claimed ready jobs. `claims = 0` is re-checked on
   * the job's latest version, so a job a claimer leased while this waited is skipped.
   */
  holdReady(workflowId: string): Promise<number>;
  /** Up to `limit` held jobs back to ready, oldest run_at first, run_at kept (D-1760 C3). */
  releaseBatch(workflowId: string, limit: number): Promise<ReleaseBatch>;
  /** Live held jobs of the workflow, counted no further than `cap`. */
  countHeld(workflowId: string, cap: number): Promise<number>;
  /**
   * Whether any workspace has a hold, a live held job, or a released job not yet claimed
   * (`relay_intake_holds_exist`). False
   * before migration 0109 has run, when there can't be any.
   */
  anyExist(): Promise<boolean>;
}

const isUndefinedFunction = (err: unknown): boolean =>
  typeof err === 'object' && err !== null && 'code' in err && err.code === '42883';

export function createIntakeHoldRepository(
  db: Kysely<Database>,
  scope: WorkspaceScope = DEFAULT_SCOPE,
): IntakeHoldRepository {
  const ws = scope.workspaceId;

  async function get(workflowId: string): Promise<IntakeHold | null> {
    const row = await db
      .selectFrom('workflow_intake_holds')
      .select(['held_at', 'held_by', 'reason'])
      .where('workspace_id', '=', ws)
      .where('workflow_id', '=', workflowId)
      .executeTakeFirst();
    return row === undefined
      ? null
      : { heldAt: row.held_at, heldBy: row.held_by, reason: row.reason };
  }

  async function countHeld(workflowId: string, cap: number): Promise<number> {
    // Literal state, so the partial index matches on a generic plan too (D-1760 C6).
    const { rows } = await sql<{ n: string | number }>`SELECT count(*) AS n FROM (
        SELECT 1 FROM jobs j JOIN runs r ON r.id = j.run_id
         WHERE j.workspace_id = ${ws} AND j.intake_held_at IS NOT NULL AND j.state = 'parked'
           AND r.workflow_id = ${workflowId}
         LIMIT ${cap}) held`.execute(db);
    const row = rows[0];
    if (row === undefined) throw new Error('count(held jobs) returned no row');
    return toSafeInt(row.n, 'count(held jobs)');
  }

  return {
    async admission(workflowId, cap) {
      const row = await db
        .selectFrom('workflows')
        .select(sql<number>`1`.as('one'))
        .where('id', '=', workflowId)
        .where('workspace_id', '=', ws)
        .forKeyShare()
        .executeTakeFirst();
      if (row === undefined) return { found: false, held: false, heldRuns: 0 };
      const hold = await get(workflowId);
      if (hold === null) return { found: true, held: false, heldRuns: 0 };
      return {
        found: true,
        held: true,
        heldRuns: cap === null ? 0 : await countHeld(workflowId, cap),
      };
    },

    async lockWorkflow(workflowId) {
      const row = await db
        .selectFrom('workflows')
        .select(sql<number>`1`.as('one'))
        .where('id', '=', workflowId)
        .where('workspace_id', '=', ws)
        .forUpdate()
        .executeTakeFirst();
      return row !== undefined;
    },

    get,

    async place(workflowId, heldBy, reason) {
      await db
        .insertInto('workflow_intake_holds')
        .values({ workspace_id: ws, workflow_id: workflowId, held_by: heldBy, reason })
        .onConflict((oc) => oc.columns(['workspace_id', 'workflow_id']).doNothing())
        .execute();
      const hold = await get(workflowId);
      if (hold === null) throw new Error(`intake hold on ${workflowId} vanished under its lock`);
      return hold;
    },

    async remove(workflowId) {
      const res = await db
        .deleteFrom('workflow_intake_holds')
        .where('workspace_id', '=', ws)
        .where('workflow_id', '=', workflowId)
        .executeTakeFirst();
      return Number(res.numDeletedRows) === 1;
    },

    async holdReady(workflowId) {
      // The runs row in the join keeps this statement's snapshot when the job row is re-checked,
      // so the job's own claims = 0 is what keeps a just-claimed run out (D-1760 R1).
      const { rows } = await sql`UPDATE jobs j
           SET state = 'parked', intake_held_at = now(), updated_at = now()
          FROM runs r
         WHERE r.id = j.run_id AND r.workflow_id = ${workflowId} AND r.workspace_id = ${ws}
           AND r.status = 'queued' AND r.started_at IS NULL AND r.cancel_requested_at IS NULL
           AND j.workspace_id = ${ws} AND j.state = 'ready' AND j.claims = 0
        RETURNING j.run_id`.execute(db);
      return rows.length;
    },

    async releaseBatch(workflowId, limit) {
      // The batch is read without locks; the UPDATE re-checks state and intake_held_at on each
      // job's latest version, so a held run cancelled meanwhile (done) is skipped.
      const { rows } = await sql<{ selected: string | number; released: string | number }>`
        WITH batch AS (
          SELECT j.run_id FROM jobs j JOIN runs r ON r.id = j.run_id
           WHERE j.workspace_id = ${ws} AND j.intake_held_at IS NOT NULL AND j.state = 'parked'
             AND r.workflow_id = ${workflowId}
           ORDER BY j.run_at, j.run_id
           LIMIT ${limit}),
        released AS (
          UPDATE jobs j
             SET state = 'ready', intake_held_at = NULL, intake_released_at = now(),
                 updated_at = now()
            FROM batch
           WHERE j.run_id = batch.run_id AND j.state = 'parked' AND j.intake_held_at IS NOT NULL
          RETURNING j.run_id)
        SELECT (SELECT count(*) FROM batch) AS selected,
               (SELECT count(*) FROM released) AS released`.execute(db);
      const row = rows[0];
      if (row === undefined) throw new Error('release batch returned no row');
      return {
        selected: toSafeInt(row.selected, 'release batch selected'),
        released: toSafeInt(row.released, 'release batch released'),
      };
    },

    countHeld,

    async anyExist() {
      try {
        const { rows } = await sql<{ any: boolean }>`
          SELECT relay_intake_holds_exist() AS any`.execute(db);
        return rows[0]?.any === true;
      } catch (err) {
        // 42883: the function isn't there, so 0109 hasn't run and no hold can exist.
        if (isUndefinedFunction(err)) return false;
        throw err;
      }
    },
  };
}
