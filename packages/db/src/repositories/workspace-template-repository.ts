import { sql, type Kysely } from 'kysely';
import type { Database } from '../schema/tables.js';
import { DEFAULT_SCOPE, type WorkspaceScope } from './tenancy.js';

/** A template a member saved from a workflow (REQ-345). */
export interface WorkspaceTemplateRow {
  readonly id: string;
  readonly name: string;
  readonly manifest: unknown;
  readonly manifestSha256: string;
  readonly sourceWorkflowId: string;
  readonly createdBy: string | null;
  readonly createdAt: Date;
}

export type WorkspaceTemplateInsert =
  | { readonly kind: 'saved'; readonly template: WorkspaceTemplateRow }
  | { readonly kind: 'exists' }
  | { readonly kind: 'limit' };

export interface WorkspaceTemplateRepository {
  /** Newest first. */
  list(): Promise<WorkspaceTemplateRow[]>;
  get(id: string): Promise<WorkspaceTemplateRow | null>;
  /**
   * Stores a template unless the id is taken or the workspace already holds `max`. Saves in one
   * workspace queue on a transaction-scoped advisory lock, so two can't both pass the count.
   */
  insert(
    fields: Omit<WorkspaceTemplateRow, 'createdAt'>,
    max: number,
  ): Promise<WorkspaceTemplateInsert>;
  /** False when there was none. */
  delete(id: string): Promise<boolean>;
}

const COLUMNS = [
  'id',
  'name',
  'manifest',
  'manifest_sha256',
  'source_workflow_id',
  'created_by',
  'created_at',
] as const;

const toRow = (r: {
  id: string;
  name: string;
  manifest: unknown;
  manifest_sha256: string;
  source_workflow_id: string;
  created_by: string | null;
  created_at: Date;
}): WorkspaceTemplateRow => ({
  id: r.id,
  name: r.name,
  manifest: r.manifest,
  manifestSha256: r.manifest_sha256,
  sourceWorkflowId: r.source_workflow_id,
  createdBy: r.created_by,
  createdAt: r.created_at,
});

export function createWorkspaceTemplateRepository(
  db: Kysely<Database>,
  scope: WorkspaceScope = DEFAULT_SCOPE,
): WorkspaceTemplateRepository {
  const ws = scope.workspaceId;
  const rows = () =>
    db.selectFrom('workspace_templates').select(COLUMNS).where('workspace_id', '=', ws);
  return {
    async list() {
      return (await rows().orderBy('created_at', 'desc').orderBy('id').execute()).map(toRow);
    },
    async get(id) {
      const row = await rows().where('id', '=', id).executeTakeFirst();
      return row === undefined ? null : toRow(row);
    },
    async insert(fields, max) {
      await sql`SELECT pg_advisory_xact_lock(hashtextextended(${`relay.workspace_templates:${ws}`}, 0))`.execute(
        db,
      );
      if ((await rows().where('id', '=', fields.id).executeTakeFirst()) !== undefined)
        return { kind: 'exists' };
      const { n } = await db
        .selectFrom('workspace_templates')
        .select((eb) => eb.fn.countAll<string>().as('n'))
        .where('workspace_id', '=', ws)
        .executeTakeFirstOrThrow();
      if (Number(n) >= max) return { kind: 'limit' };
      const row = await db
        .insertInto('workspace_templates')
        .values({
          workspace_id: ws,
          id: fields.id,
          name: fields.name,
          manifest: JSON.stringify(fields.manifest),
          manifest_sha256: fields.manifestSha256,
          source_workflow_id: fields.sourceWorkflowId,
          created_by: fields.createdBy,
        })
        .onConflict((oc) => oc.columns(['workspace_id', 'id']).doNothing())
        .returning(COLUMNS)
        .executeTakeFirst();
      return row === undefined ? { kind: 'exists' } : { kind: 'saved', template: toRow(row) };
    },
    async delete(id) {
      const res = await db
        .deleteFrom('workspace_templates')
        .where('workspace_id', '=', ws)
        .where('id', '=', id)
        .executeTakeFirst();
      return res.numDeletedRows > 0n;
    },
  };
}
