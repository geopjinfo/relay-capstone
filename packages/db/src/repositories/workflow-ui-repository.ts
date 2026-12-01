import { sql, type Kysely } from 'kysely';
import type { Database } from '../schema/tables.js';
import { DEFAULT_SCOPE, type WorkspaceScope } from './tenancy.js';

/** A workflow's builder metadata (REQ-313): the editor's copy, version 0. */
export interface WorkflowUiRow {
  /** As stored; the api checks its shape on the way in and out. */
  readonly ui: unknown;
  /** Starts at 1 and goes up by one per save; 0 means nothing is stored yet. */
  readonly revision: number;
  readonly updatedBy: string | null;
  readonly updatedAt: Date | null;
}

export type WorkflowUiSave =
  | { readonly kind: 'saved'; readonly row: WorkflowUiRow }
  /** `expected` didn't match: the stored row as it is now. */
  | { readonly kind: 'conflict'; readonly row: WorkflowUiRow };

export interface WorkflowUiRepository {
  /** The editor's copy, or an empty one at revision 0 when none is stored. */
  get(workflowId: string): Promise<WorkflowUiRow>;
  /**
   * Replaces the editor's copy when its revision is still `expected` (0 for none yet). The
   * workflow row must exist; the caller checks it in the same transaction.
   */
  save(
    workflowId: string,
    ui: unknown,
    expected: number,
    updatedBy: string | null,
  ): Promise<WorkflowUiSave>;
  /**
   * Writes the editor's copy whatever its revision, for a draft commit (REQ-314) that already
   * holds the workflow row lock; the revision still goes up so open tabs see a conflict.
   */
  replace(workflowId: string, ui: unknown, updatedBy: string | null): Promise<WorkflowUiRow>;
}

const EMPTY: WorkflowUiRow = { ui: {}, revision: 0, updatedBy: null, updatedAt: null };

export function createWorkflowUiRepository(
  db: Kysely<Database>,
  scope: WorkspaceScope = DEFAULT_SCOPE,
): WorkflowUiRepository {
  const ws = scope.workspaceId;
  async function read(workflowId: string): Promise<WorkflowUiRow> {
    const row = await db
      .selectFrom('workflow_ui')
      .select(['ui', 'revision', 'updated_by', 'updated_at'])
      .where('workspace_id', '=', ws)
      .where('workflow_id', '=', workflowId)
      .where('version', '=', 0)
      .executeTakeFirst();
    return row === undefined
      ? EMPTY
      : {
          ui: row.ui,
          revision: Number(row.revision),
          updatedBy: row.updated_by,
          updatedAt: row.updated_at,
        };
  }
  return {
    get: (workflowId) => read(workflowId),
    async replace(workflowId, ui, updatedBy) {
      const body = JSON.stringify(ui);
      const row = await db
        .insertInto('workflow_ui')
        .values({ workspace_id: ws, workflow_id: workflowId, ui: body, updated_by: updatedBy })
        .onConflict((oc) =>
          oc.columns(['workspace_id', 'workflow_id', 'version']).doUpdateSet({
            ui: body,
            revision: sql<string>`workflow_ui.revision + 1`,
            updated_by: updatedBy,
            updated_at: sql<Date>`now()`,
          }),
        )
        .returning(['ui', 'revision', 'updated_by', 'updated_at'])
        .executeTakeFirstOrThrow();
      return {
        ui: row.ui,
        revision: Number(row.revision),
        updatedBy: row.updated_by,
        updatedAt: row.updated_at,
      };
    },
    async save(workflowId, ui, expected, updatedBy) {
      const body = JSON.stringify(ui);
      if (expected === 0) {
        // First save: the insert either lands or meets a row a concurrent save just wrote.
        const inserted = await db
          .insertInto('workflow_ui')
          .values({ workspace_id: ws, workflow_id: workflowId, ui: body, updated_by: updatedBy })
          .onConflict((oc) => oc.columns(['workspace_id', 'workflow_id', 'version']).doNothing())
          .returning(['ui', 'revision', 'updated_by', 'updated_at'])
          .executeTakeFirst();
        if (inserted === undefined) return { kind: 'conflict', row: await read(workflowId) };
        return {
          kind: 'saved',
          row: {
            ui: inserted.ui,
            revision: Number(inserted.revision),
            updatedBy: inserted.updated_by,
            updatedAt: inserted.updated_at,
          },
        };
      }
      // Compare and set in one statement, so two saves of one revision can't both win.
      const updated = await db
        .updateTable('workflow_ui')
        .set({
          ui: body,
          revision: sql<string>`revision + 1`,
          updated_by: updatedBy,
          updated_at: sql<Date>`now()`,
        })
        .where('workspace_id', '=', ws)
        .where('workflow_id', '=', workflowId)
        .where('version', '=', 0)
        .where('revision', '=', String(expected))
        .returning(['ui', 'revision', 'updated_by', 'updated_at'])
        .executeTakeFirst();
      if (updated === undefined) return { kind: 'conflict', row: await read(workflowId) };
      return {
        kind: 'saved',
        row: {
          ui: updated.ui,
          revision: Number(updated.revision),
          updatedBy: updated.updated_by,
          updatedAt: updated.updated_at,
        },
      };
    },
  };
}
