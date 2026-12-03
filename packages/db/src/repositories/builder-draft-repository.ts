import { sql, type Kysely } from 'kysely';
import type { Database } from '../schema/tables.js';
import { DEFAULT_SCOPE, type WorkspaceScope } from './tenancy.js';

/** The builder's autosave copy of a workflow (REQ-314). */
export interface BuilderDraftRow {
  /** As stored; the api checks the shape on the way out and the definition again at commit. */
  readonly definition: unknown;
  readonly ui: unknown;
  readonly revision: number;
  /** sha256 hex of the canonical definition the draft started from. */
  readonly baseSha256: string;
  readonly updatedBy: string | null;
  readonly updatedAt: Date;
}

export type BuilderDraftSave =
  | { readonly kind: 'saved'; readonly row: BuilderDraftRow }
  /** `expected` didn't match: the draft as it is now, or null when there is none. */
  | { readonly kind: 'conflict'; readonly row: BuilderDraftRow | null };

export interface BuilderDraftRepository {
  get(workflowId: string): Promise<BuilderDraftRow | null>;
  /** Locks the draft row until the transaction ends; the caller locks the workflow row first. */
  getForUpdate(workflowId: string): Promise<BuilderDraftRow | null>;
  /**
   * Replaces the draft when its revision is still `expected`; 0 starts one, recording
   * `baseSha256`. Later saves keep the base the draft started from.
   */
  save(
    workflowId: string,
    draft: { readonly definition: unknown; readonly ui: unknown },
    expected: number,
    updatedBy: string | null,
    baseSha256: string,
  ): Promise<BuilderDraftSave>;
  /** Deletes the draft at revision `expected`; false when it isn't there at that revision. */
  remove(workflowId: string, expected: number): Promise<boolean>;
}

const COLUMNS = [
  'definition',
  'ui',
  'revision',
  'base_sha256',
  'updated_by',
  'updated_at',
] as const;

interface RawRow {
  readonly definition: unknown;
  readonly ui: unknown;
  readonly revision: string;
  readonly base_sha256: string;
  readonly updated_by: string | null;
  readonly updated_at: Date;
}

const toRow = (r: RawRow): BuilderDraftRow => ({
  definition: r.definition,
  ui: r.ui,
  revision: Number(r.revision),
  baseSha256: r.base_sha256,
  updatedBy: r.updated_by,
  updatedAt: r.updated_at,
});

export function createBuilderDraftRepository(
  db: Kysely<Database>,
  scope: WorkspaceScope = DEFAULT_SCOPE,
): BuilderDraftRepository {
  const ws = scope.workspaceId;
  const select = (workflowId: string) =>
    db
      .selectFrom('workflow_builder_drafts')
      .select(COLUMNS)
      .where('workspace_id', '=', ws)
      .where('workflow_id', '=', workflowId);
  const read = async (workflowId: string): Promise<BuilderDraftRow | null> => {
    const row = await select(workflowId).executeTakeFirst();
    return row === undefined ? null : toRow(row);
  };
  return {
    get: read,
    async getForUpdate(workflowId) {
      const row = await select(workflowId).forUpdate().executeTakeFirst();
      return row === undefined ? null : toRow(row);
    },
    async save(workflowId, draft, expected, updatedBy, baseSha256) {
      const definition = JSON.stringify(draft.definition);
      const ui = JSON.stringify(draft.ui);
      if (expected === 0) {
        const inserted = await db
          .insertInto('workflow_builder_drafts')
          .values({
            workspace_id: ws,
            workflow_id: workflowId,
            definition,
            ui,
            base_sha256: baseSha256,
            updated_by: updatedBy,
          })
          .onConflict((oc) => oc.columns(['workspace_id', 'workflow_id']).doNothing())
          .returning(COLUMNS)
          .executeTakeFirst();
        return inserted === undefined
          ? { kind: 'conflict', row: await read(workflowId) }
          : { kind: 'saved', row: toRow(inserted) };
      }
      const updated = await db
        .updateTable('workflow_builder_drafts')
        .set({
          definition,
          ui,
          revision: sql<string>`revision + 1`,
          updated_by: updatedBy,
          updated_at: sql<Date>`now()`,
        })
        .where('workspace_id', '=', ws)
        .where('workflow_id', '=', workflowId)
        .where('revision', '=', String(expected))
        .returning(COLUMNS)
        .executeTakeFirst();
      return updated === undefined
        ? { kind: 'conflict', row: await read(workflowId) }
        : { kind: 'saved', row: toRow(updated) };
    },
    async remove(workflowId, expected) {
      const res = await db
        .deleteFrom('workflow_builder_drafts')
        .where('workspace_id', '=', ws)
        .where('workflow_id', '=', workflowId)
        .where('revision', '=', String(expected))
        .executeTakeFirst();
      return res.numDeletedRows > 0n;
    },
  };
}
