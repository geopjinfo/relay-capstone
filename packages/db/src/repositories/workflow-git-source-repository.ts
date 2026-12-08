import type { Kysely } from 'kysely';
import type { Database } from '../schema/tables.js';
import { DEFAULT_SCOPE, type WorkspaceScope } from './tenancy.js';

/** The file in a repository that manages a workflow (REQ-504). */
export interface GitSource {
  readonly workflowId: string;
  readonly repository: string;
  readonly path: string;
  readonly ref: string;
  readonly commitSha: string;
  readonly updatedBy: string;
  readonly updatedAt: Date;
}

export interface NewGitSource {
  readonly repository: string;
  readonly path: string;
  readonly ref: string;
  readonly commitSha: string;
}

export interface WorkflowGitSourceRepository {
  get(workflowId: string): Promise<GitSource | null>;
  /** Sets or replaces the link. The caller holds the workflow row's lock (workflows first). */
  put(workflowId: string, source: NewGitSource, actor: string): Promise<GitSource>;
  /** The removed link, null when there was none. */
  remove(workflowId: string): Promise<GitSource | null>;
}

const COLUMNS = [
  'workflow_id',
  'repository',
  'path',
  'ref',
  'commit_sha',
  'updated_by',
  'updated_at',
] as const;

interface Row {
  workflow_id: string;
  repository: string;
  path: string;
  ref: string;
  commit_sha: string;
  updated_by: string;
  updated_at: Date;
}

const toSource = (row: Row): GitSource => ({
  workflowId: row.workflow_id,
  repository: row.repository,
  path: row.path,
  ref: row.ref,
  commitSha: row.commit_sha,
  updatedBy: row.updated_by,
  updatedAt: row.updated_at,
});

/** The api's: which workflows a Git repository manages, in its workspace. */
export function createWorkflowGitSourceRepository(
  db: Kysely<Database>,
  scope: WorkspaceScope = DEFAULT_SCOPE,
): WorkflowGitSourceRepository {
  const ws = scope.workspaceId;
  return {
    async get(workflowId) {
      const row = await db
        .selectFrom('workflow_git_sources')
        .select(COLUMNS)
        .where('workspace_id', '=', ws)
        .where('workflow_id', '=', workflowId)
        .executeTakeFirst();
      return row === undefined ? null : toSource(row);
    },

    async put(workflowId, source, actor) {
      const values = {
        repository: source.repository,
        path: source.path,
        ref: source.ref,
        commit_sha: source.commitSha,
        updated_by: actor,
      };
      const row = await db
        .insertInto('workflow_git_sources')
        .values({ workspace_id: ws, workflow_id: workflowId, ...values })
        .onConflict((oc) =>
          oc.columns(['workspace_id', 'workflow_id']).doUpdateSet((eb) => ({
            ...values,
            updated_at: eb.fn('clock_timestamp'),
          })),
        )
        .returning(COLUMNS)
        .executeTakeFirstOrThrow();
      return toSource(row);
    },

    async remove(workflowId) {
      const row = await db
        .deleteFrom('workflow_git_sources')
        .where('workspace_id', '=', ws)
        .where('workflow_id', '=', workflowId)
        .returning(COLUMNS)
        .executeTakeFirst();
      return row === undefined ? null : toSource(row);
    },
  };
}
