import { sql, type Kysely } from 'kysely';
import type { Database } from '../schema/tables.js';
import { DEFAULT_SCOPE, type WorkspaceScope } from './tenancy.js';

/** An example workflow (REQ-346) with the workflow's current name and status. */
export interface ExampleWorkflow {
  readonly workflowId: string;
  readonly templateId: string;
  readonly name: string;
  readonly status: 'draft' | 'published';
  readonly loadedAt: Date;
}

/** What `relay_remove_example` did with one workflow. */
export type ExampleRemoval =
  'removed' | 'not_found' | 'not_example' | 'published' | 'has_runs' | 'edited' | 'configured';

const REMOVALS: ReadonlySet<string> = new Set<ExampleRemoval>([
  'removed',
  'not_found',
  'not_example',
  'published',
  'has_runs',
  'edited',
  'configured',
]);

const isRemoval = (v: string): v is ExampleRemoval => REMOVALS.has(v);

export interface ExampleRepository {
  /** Oldest first. */
  list(): Promise<ExampleWorkflow[]>;
  /** The template ids already loaded in this workspace. */
  loadedTemplates(): Promise<Set<string>>;
  /**
   * Tags a workflow created in this same transaction, hashing the definition as stored. False
   * when the template is already loaded here (the caller's draft then rolls back with it).
   */
  tag(workflowId: string, templateId: string): Promise<boolean>;
  /**
   * Deletes the workflow if it is still the untouched example draft in the transaction's
   * workspace (relay.workspace_id, which the function reads itself); otherwise says why not.
   */
  remove(workflowId: string): Promise<ExampleRemoval>;
}

export function createExampleRepository(
  db: Kysely<Database>,
  scope: WorkspaceScope = DEFAULT_SCOPE,
): ExampleRepository {
  const ws = scope.workspaceId;
  return {
    async list() {
      const rows = await db
        .selectFrom('workflow_examples as e')
        .innerJoin('workflows as w', (j) =>
          j.onRef('w.id', '=', 'e.workflow_id').onRef('w.workspace_id', '=', 'e.workspace_id'),
        )
        .select(['e.workflow_id', 'e.template_id', 'e.loaded_at', 'w.name', 'w.status'])
        .where('e.workspace_id', '=', ws)
        .orderBy('e.loaded_at')
        .orderBy('e.workflow_id')
        .execute();
      return rows.map((r) => ({
        workflowId: r.workflow_id,
        templateId: r.template_id,
        name: r.name,
        status: r.status,
        loadedAt: r.loaded_at,
      }));
    },

    async loadedTemplates() {
      const rows = await db
        .selectFrom('workflow_examples')
        .select('template_id')
        .where('workspace_id', '=', ws)
        .execute();
      return new Set(rows.map((r) => r.template_id));
    },

    async tag(workflowId, templateId) {
      // Hashed in SQL from the stored jsonb text, the same bytes relay_remove_example hashes.
      const row = await db
        .insertInto('workflow_examples')
        .columns(['workspace_id', 'workflow_id', 'template_id', 'loaded_sha256'])
        .expression(
          db
            .selectFrom('workflows')
            .select([
              'workspace_id',
              'id',
              sql<string>`${templateId}::text`.as('template_id'),
              sql<Buffer>`sha256(convert_to(definition::text, 'UTF8'))`.as('loaded_sha256'),
            ])
            .where('id', '=', workflowId)
            .where('workspace_id', '=', ws),
        )
        .onConflict((oc) => oc.doNothing())
        .returning('workflow_id')
        .executeTakeFirst();
      return row !== undefined;
    },

    async remove(workflowId) {
      const { rows } = await sql<{
        outcome: string;
      }>`SELECT relay_remove_example(${workflowId}) AS outcome`.execute(db);
      const outcome = rows[0]?.outcome;
      if (outcome === undefined || !isRemoval(outcome)) {
        throw new Error(`relay_remove_example returned ${String(outcome)}`);
      }
      return outcome;
    },
  };
}
