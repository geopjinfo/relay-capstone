import { sql, type Kysely } from 'kysely';
import type { Database } from '../schema/tables.js';
import type { WorkspaceScope } from './tenancy.js';

/** A parked call_workflow step with no child yet (REQ-285). */
export interface PendingChildCall {
  readonly parentRunId: string;
  readonly stepSeq: number;
  /** The waitpoint's request, as the worker wrote it; the router checks its shape. */
  readonly request: unknown;
  /** The parent's own depth: 0 for a run nobody called. */
  readonly parentDepth: number;
}

/** A parked call_workflow step whose child has ended, so its result is owed. */
export interface EndedChild {
  readonly parentRunId: string;
  readonly stepSeq: number;
  readonly childRunId: string;
  readonly status: 'succeeded' | 'failed' | 'cancelled';
  readonly error: unknown;
}

export interface ChildRunRepository {
  /** Pending child_run waitpoints with no child run yet, oldest first. */
  pendingCalls(limit: number): Promise<readonly PendingChildCall[]>;
  /** Pending child_run waitpoints whose child has ended, oldest first. */
  endedChildren(limit: number): Promise<readonly EndedChild[]>;
  /**
   * Live child runs whose parent no longer waits for them: the parent ended or was cancelled
   * (its waitpoint closed), its wait timed out, or the parent is gone.
   */
  orphanedChildren(limit: number): Promise<readonly string[]>;
  /** The output of the child's last succeeded step, or null when none. */
  lastOutput(childRunId: string): Promise<unknown>;
}

const LIVE = ['queued', 'running', 'waiting_approval'] as const;
const ENDED = ['succeeded', 'failed', 'cancelled'] as const;

/**
 * The child-run router's reads (REQ-285, D-1652). Plain reads: the router then takes each item
 * in its own transaction, locking only the run it changes.
 */
export function createChildRunRepository(
  db: Kysely<Database>,
  scope?: WorkspaceScope,
): ChildRunRepository {
  const ws = scope?.workspaceId;

  return {
    async pendingCalls(limit) {
      const rows = await db
        .selectFrom('waitpoints as w')
        .innerJoin('runs as parent', 'parent.id', 'w.run_id')
        .select([
          'w.run_id as parent_run_id',
          'w.step_seq',
          'w.request',
          'parent.call_depth as parent_depth',
        ])
        .where('w.kind', '=', 'child_run')
        .where('w.status', '=', 'pending')
        .where('w.deadline_at', '>', sql<Date>`now()`)
        .$if(ws !== undefined, (qb) => qb.where('w.workspace_id', '=', ws ?? ''))
        .where((eb) =>
          eb.not(
            eb.exists(
              eb
                .selectFrom('runs as child')
                .select('child.id')
                .whereRef('child.parent_run_id', '=', 'w.run_id')
                .whereRef('child.parent_step_seq', '=', 'w.step_seq'),
            ),
          ),
        )
        .orderBy('w.created_at')
        .limit(limit)
        .execute();
      return rows.map((r) => ({
        parentRunId: r.parent_run_id,
        stepSeq: r.step_seq,
        request: r.request,
        parentDepth: r.parent_depth,
      }));
    },

    async endedChildren(limit) {
      const rows = await db
        .selectFrom('waitpoints as w')
        .innerJoin('runs as child', (j) =>
          j
            .onRef('child.parent_run_id', '=', 'w.run_id')
            .onRef('child.parent_step_seq', '=', 'w.step_seq'),
        )
        .select([
          'w.run_id as parent_run_id',
          'w.step_seq',
          'child.id as child_run_id',
          'child.status',
          'child.error',
        ])
        .where('w.kind', '=', 'child_run')
        .where('w.status', '=', 'pending')
        .$if(ws !== undefined, (qb) => qb.where('w.workspace_id', '=', ws ?? ''))
        .where('child.status', 'in', ENDED)
        .orderBy('w.created_at')
        .limit(limit)
        .execute();
      return rows.flatMap((r) =>
        r.status === 'succeeded' || r.status === 'failed' || r.status === 'cancelled'
          ? [
              {
                parentRunId: r.parent_run_id,
                stepSeq: r.step_seq,
                childRunId: r.child_run_id,
                status: r.status,
                error: r.error,
              },
            ]
          : [],
      );
    },

    async orphanedChildren(limit) {
      // Starts from live runs (runs_status_idx), which the queue keeps few.
      const rows = await db
        .selectFrom('runs as child')
        .leftJoin('waitpoints as w', (j) =>
          j
            .onRef('w.run_id', '=', 'child.parent_run_id')
            .onRef('w.step_seq', '=', 'child.parent_step_seq'),
        )
        .select('child.id')
        .where('child.status', 'in', LIVE)
        .where('child.parent_run_id', 'is not', null)
        .$if(ws !== undefined, (qb) => qb.where('child.workspace_id', '=', ws ?? ''))
        .where(sql<boolean>`w.status IS DISTINCT FROM 'pending'`)
        .orderBy('child.created_at')
        .limit(limit)
        .execute();
      return rows.map((r) => r.id);
    },

    async lastOutput(childRunId) {
      const row = await db
        .selectFrom('steps')
        .select('output')
        .where('run_id', '=', childRunId)
        .where('status', '=', 'succeeded')
        .$if(ws !== undefined, (qb) => qb.where('workspace_id', '=', ws ?? ''))
        .orderBy('step_seq', 'desc')
        .limit(1)
        .executeTakeFirst();
      return row?.output ?? null;
    },
  };
}
