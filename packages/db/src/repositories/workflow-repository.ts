import { sql, type ExpressionBuilder, type Kysely, type Selectable } from 'kysely';
import { parseDefinition, type WorkflowDefinition } from '@relay/engine';
import { RepositoryError } from '../errors.js';
import type { Database, WorkflowsTable } from '../schema/tables.js';
import type { WorkspaceScope } from './tenancy.js';

export type WorkflowStatus = 'draft' | 'published';

export interface WorkflowRecord {
  readonly id: string;
  readonly name: string;
  readonly description: string | null;
  readonly status: WorkflowStatus;
  /** Verbatim, `trigger.secret` included; api response mappers redact it. */
  readonly definition: WorkflowDefinition;
  readonly createdAt: Date;
  readonly updatedAt: Date;
  readonly publishedAt: Date | null;
}

export type CreateOutcome =
  { readonly kind: 'created'; readonly workflow: WorkflowRecord } | { readonly kind: 'duplicate' };
export type UpdateOutcome =
  { readonly kind: 'updated'; readonly workflow: WorkflowRecord } | { readonly kind: 'not_found' };
export type PublishOutcome =
  | { readonly kind: 'published'; readonly workflow: WorkflowRecord }
  | { readonly kind: 'not_found' }
  /** The definition changed after the caller validated it. */
  | { readonly kind: 'changed' };

export interface WorkflowRepository {
  /** A new draft; its id is the definition's id. */
  create(definition: WorkflowDefinition): Promise<CreateOutcome>;
  /** Seeds only: inserts as published unless the id exists, so an API edit survives (D-026). */
  insertPublishedIfAbsent(definition: WorkflowDefinition): Promise<boolean>;
  get(id: string): Promise<WorkflowRecord | null>;
  /** `get` with the row locked FOR UPDATE: an api edit that reads stored values before it writes. */
  getForUpdate(id: string): Promise<WorkflowRecord | null>;
  /** Every workflow, newest first. */
  list(): Promise<readonly WorkflowRecord[]>;
  /** Replaces the definition; a published workflow moves back to draft (D-024). */
  update(id: string, definition: WorkflowDefinition): Promise<UpdateOutcome>;
  /**
   * Publishes `id` only if its stored definition still equals `validated`, the one the caller
   * just validated, so a concurrent edit can't publish unchecked.
   */
  publish(id: string, validated: WorkflowDefinition): Promise<PublishOutcome>;
}

const COLUMNS = [
  'id',
  'name',
  'description',
  'status',
  'definition',
  'created_at',
  'updated_at',
  'published_at',
] as const;

function toWorkflow(
  row: Pick<Selectable<WorkflowsTable>, (typeof COLUMNS)[number]>,
): WorkflowRecord {
  const parsed = parseDefinition(row.definition);
  if (!parsed.ok) {
    throw new RepositoryError('unexpected_row', `workflows.definition of ${row.id} does not parse`);
  }
  return {
    id: row.id,
    name: row.name,
    description: row.description,
    status: row.status,
    definition: parsed.definition,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    publishedAt: row.published_at,
  };
}

const json = (definition: WorkflowDefinition): string => JSON.stringify(definition);

/** With a scope, every read and write sees only that workspace's workflows (REQ-210). */
export function createWorkflowRepository(
  db: Kysely<Database>,
  scope?: WorkspaceScope,
): WorkflowRepository {
  const ws = scope?.workspaceId;
  const inWorkspace = (eb: ExpressionBuilder<Database, 'workflows'>) =>
    ws === undefined ? eb.lit(true) : eb('workspace_id', '=', ws);
  return {
    async create(definition) {
      // ON CONFLICT instead of catching 23505: a unique violation would abort the caller's
      // whole transaction.
      const row = await db
        .insertInto('workflows')
        .values({
          id: definition.id,
          name: definition.name,
          description: definition.description ?? null,
          status: 'draft',
          definition: json(definition),
          workspace_id: ws,
        })
        .onConflict((oc) => oc.column('id').doNothing())
        .returning(COLUMNS)
        .executeTakeFirst();
      return row === undefined
        ? { kind: 'duplicate' }
        : { kind: 'created', workflow: toWorkflow(row) };
    },

    async insertPublishedIfAbsent(definition) {
      const res = await db
        .insertInto('workflows')
        .values({
          id: definition.id,
          name: definition.name,
          description: definition.description ?? null,
          status: 'published',
          definition: json(definition),
          published_at: sql<Date>`now()`,
          workspace_id: ws,
        })
        .onConflict((oc) => oc.column('id').doNothing())
        .executeTakeFirst();
      return Number(res.numInsertedOrUpdatedRows ?? 0) === 1;
    },

    async get(id) {
      const row = await db
        .selectFrom('workflows')
        .select(COLUMNS)
        .where('id', '=', id)
        .where(inWorkspace)
        .executeTakeFirst();
      return row === undefined ? null : toWorkflow(row);
    },

    async getForUpdate(id) {
      const row = await db
        .selectFrom('workflows')
        .select(COLUMNS)
        .where('id', '=', id)
        .where(inWorkspace)
        .forUpdate()
        .executeTakeFirst();
      return row === undefined ? null : toWorkflow(row);
    },

    async list() {
      const rows = await db
        .selectFrom('workflows')
        .select(COLUMNS)
        .where(inWorkspace)
        .orderBy('created_at', 'desc')
        .orderBy('id')
        .execute();
      return rows.map(toWorkflow);
    },

    async update(id, definition) {
      // Same invariant as create: a row stores only the definition with its own id.
      if (definition.id !== id) {
        throw new RepositoryError('unexpected_row', `definition ${definition.id} given for ${id}`);
      }
      const row = await db
        .updateTable('workflows')
        .set({
          name: definition.name,
          description: definition.description ?? null,
          status: 'draft',
          definition: json(definition),
          published_at: null,
          updated_at: sql<Date>`now()`,
        })
        .where('id', '=', id)
        .where(inWorkspace)
        .returning(COLUMNS)
        .executeTakeFirst();
      return row === undefined
        ? { kind: 'not_found' }
        : { kind: 'updated', workflow: toWorkflow(row) };
    },

    async publish(id, validated) {
      const row = await db
        .updateTable('workflows')
        .set({
          status: 'published',
          // Publishing an already published workflow keeps the time it first froze.
          published_at: sql<Date>`coalesce(published_at, now())`,
          updated_at: sql<Date>`now()`,
        })
        .where('id', '=', id)
        .where(inWorkspace)
        .where('definition', '=', sql`${json(validated)}::jsonb`)
        .returning(COLUMNS)
        .executeTakeFirst();
      if (row !== undefined) return { kind: 'published', workflow: toWorkflow(row) };
      const exists = await db
        .selectFrom('workflows')
        .select('id')
        .where('id', '=', id)
        .where(inWorkspace)
        .executeTakeFirst();
      return exists === undefined ? { kind: 'not_found' } : { kind: 'changed' };
    },
  };
}
