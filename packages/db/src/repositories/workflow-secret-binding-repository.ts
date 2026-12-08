import type { Kysely } from 'kysely';
import type { Database } from '../schema/tables.js';
import { DEFAULT_SCOPE, type WorkspaceScope } from './tenancy.js';

/** One tenant's bindings on a workflow (REQ-384): definition name to the secret sent instead. */
export interface TenantBindings {
  readonly tenant: string;
  readonly bindings: Readonly<Record<string, string>>;
  readonly updatedBy: string;
  readonly updatedAt: Date;
}

export interface WorkflowSecretBindingRepository {
  /**
   * Locks the workflow row FOR NO KEY UPDATE, so concurrent writes of its bindings queue while
   * triggers, which take KEY SHARE through the runs foreign key, keep inserting runs. False when
   * there is no such workflow in the workspace.
   */
  lockWorkflow(workflowId: string): Promise<boolean>;
  /** Every tenant's bindings on the workflow, by tenant then name. */
  list(workflowId: string): Promise<TenantBindings[]>;
  /**
   * Replaces one tenant's whole map; an empty map removes it. Returns the map it replaced, empty
   * when there was none. The caller holds `lockWorkflow` (workflows first).
   */
  replace(
    workflowId: string,
    tenant: string,
    bindings: Readonly<Record<string, string>>,
    actor: string,
  ): Promise<Readonly<Record<string, string>>>;
}

/** The api's: which secrets each tenant's runs send, per workflow, in its workspace. */
export function createWorkflowSecretBindingRepository(
  db: Kysely<Database>,
  scope: WorkspaceScope = DEFAULT_SCOPE,
): WorkflowSecretBindingRepository {
  const ws = scope.workspaceId;
  return {
    async lockWorkflow(workflowId) {
      const row = await db
        .selectFrom('workflows')
        .select('id')
        .where('id', '=', workflowId)
        .where('workspace_id', '=', ws)
        .forNoKeyUpdate()
        .executeTakeFirst();
      return row !== undefined;
    },

    async list(workflowId) {
      const rows = await db
        .selectFrom('workflow_secret_bindings')
        .select(['tenant', 'name', 'bound_to', 'updated_by', 'updated_at'])
        .where('workspace_id', '=', ws)
        .where('workflow_id', '=', workflowId)
        .orderBy('tenant')
        .orderBy('name')
        .execute();
      const out: {
        tenant: string;
        bindings: Record<string, string>;
        updatedBy: string;
        updatedAt: Date;
      }[] = [];
      for (const row of rows) {
        let last = out.at(-1);
        if (last?.tenant !== row.tenant) {
          last = {
            tenant: row.tenant,
            bindings: {},
            updatedBy: row.updated_by,
            updatedAt: row.updated_at,
          };
          out.push(last);
        }
        last.bindings[row.name] = row.bound_to;
        // A tenant's map is written whole, so its rows share one write; keep the newest anyway.
        if (row.updated_at > last.updatedAt) {
          last.updatedAt = row.updated_at;
          last.updatedBy = row.updated_by;
        }
      }
      return out;
    },

    async replace(workflowId, tenant, bindings, actor) {
      const removed = await db
        .deleteFrom('workflow_secret_bindings')
        .where('workspace_id', '=', ws)
        .where('workflow_id', '=', workflowId)
        .where('tenant', '=', tenant)
        .returning(['name', 'bound_to'])
        .execute();
      const entries = Object.entries(bindings);
      if (entries.length > 0) {
        await db
          .insertInto('workflow_secret_bindings')
          .values(
            entries.map(([name, boundTo]) => ({
              workspace_id: ws,
              workflow_id: workflowId,
              tenant,
              name,
              bound_to: boundTo,
              updated_by: actor,
            })),
          )
          .execute();
      }
      return Object.fromEntries(removed.map((r) => [r.name, r.bound_to]));
    },
  };
}
