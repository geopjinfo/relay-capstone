import { randomUUID } from 'node:crypto';
import { sql, type Kysely } from 'kysely';
import type { Database } from '../schema/tables.js';

const workspaceColumns = ['id', 'org_id', 'name'] as const;
const projectColumns = ['id', 'workspace_id', 'name', 'parent_id', 'is_default'] as const;

/** How deep projects nest; migration 0050's trigger holds the same limit (REQ-451). */
export const PROJECT_MAX_DEPTH = 5;

/** A rename's result, with the old name for the audit row. */
export interface Renamed<T> {
  readonly before: string;
  readonly after: T;
}

export type ProjectDeletion =
  | { readonly kind: 'missing' | 'default' | 'occupied' | 'has_children' }
  | { readonly kind: 'deleted'; readonly name: string };

export interface OrganizationRow {
  readonly id: string;
  readonly name: string;
}
export interface WorkspaceRow extends OrganizationRow {
  readonly org_id: string;
}
export interface ProjectRow extends OrganizationRow {
  readonly workspace_id: string;
  readonly parent_id: string | null;
  readonly is_default: boolean;
}

/** Why a parent can't take a project: it is missing, inside the project, or too deep. */
export type ParentRefusal = 'missing_parent' | 'cycle' | 'too_deep';

export type ProjectCreation =
  { readonly kind: 'created'; readonly project: ProjectRow } | { readonly kind: ParentRefusal };

export type ProjectMove =
  | { readonly kind: 'moved'; readonly before: string | null; readonly after: ProjectRow }
  | { readonly kind: 'unchanged'; readonly project: ProjectRow }
  | { readonly kind: 'missing' | 'default' | ParentRefusal };

/** The active workspace's hierarchy; RLS holds the api role to the same workspace (REQ-448). */
export interface HierarchyRepository {
  organization(): Promise<OrganizationRow | undefined>;
  workspace(): Promise<WorkspaceRow | undefined>;
  projects(): Promise<ProjectRow[]>;
  /** Undefined unless `userId` is an owner or admin of the workspace's organization. */
  renameOrganization(name: string, userId: string): Promise<Renamed<OrganizationRow> | undefined>;
  renameWorkspace(name: string): Promise<Renamed<WorkspaceRow> | undefined>;
  createProject(name: string, parentId?: string): Promise<ProjectCreation>;
  /** A null parent moves the project to the root. */
  moveProject(id: string, parentId: string | null): Promise<ProjectMove>;
  renameProject(id: string, name: string): Promise<Renamed<ProjectRow> | undefined>;
  deleteProject(id: string): Promise<ProjectDeletion>;
  /** The workflow's previous project, or undefined when the workflow or project is missing. */
  assignProject(
    workflowId: string,
    projectId: string,
  ): Promise<{ readonly before: string } | undefined>;
}

export function createHierarchyRepository(
  db: Kysely<Database>,
  workspaceId: string,
): HierarchyRepository {
  const scopedWorkspace = db.selectFrom('workspaces').where('id', '=', workspaceId);
  const scopedOrganization = scopedWorkspace.select('org_id');
  const scopedProjects = db.selectFrom('projects').where('workspace_id', '=', workspaceId);

  /**
   * The same rules migration 0050's trigger enforces, checked first so a refusal is an answer and
   * not an aborted transaction. The advisory lock is the trigger's, so the check and the write it
   * guards see the same tree.
   */
  async function checkParent(
    projectId: string | undefined,
    parentId: string,
  ): Promise<ParentRefusal | undefined> {
    await sql`SELECT pg_advisory_xact_lock(hashtextextended(${`relay.project_tree.${workspaceId}`}, 0))`.execute(
      db,
    );
    // KEY SHARE: a delete of the parent waits for this transaction, then sees the child.
    const parent = await scopedProjects
      .select('id')
      .where('id', '=', parentId)
      .forKeyShare()
      .executeTakeFirst();
    if (parent === undefined) return 'missing_parent';
    const self = projectId ?? null;
    const { rows } = await sql<{ parent_depth: number; loops: boolean; subtree: number }>`
      WITH RECURSIVE up (id, parent_id, depth) AS (
        SELECT id, parent_id, 1 FROM projects WHERE id = ${parentId} AND workspace_id = ${workspaceId}
        UNION ALL
        SELECT p.id, p.parent_id, up.depth + 1 FROM projects p
        JOIN up ON p.id = up.parent_id AND p.workspace_id = ${workspaceId}
        WHERE up.depth <= ${PROJECT_MAX_DEPTH}
      ), down (id, height) AS (
        SELECT ${self}::text, 1 WHERE ${self}::text IS NOT NULL
        UNION ALL
        SELECT p.id, down.height + 1 FROM projects p
        JOIN down ON p.parent_id = down.id AND p.workspace_id = ${workspaceId}
        WHERE down.height <= ${PROJECT_MAX_DEPTH}
      )
      SELECT (SELECT max(depth) FROM up)::int AS parent_depth,
             (SELECT coalesce(bool_or(id = ${self}::text), false) FROM up) AS loops,
             coalesce((SELECT max(height) FROM down), 1)::int AS subtree
    `.execute(db);
    const tree = rows[0];
    if (tree === undefined) return 'missing_parent';
    if (tree.loops) return 'cycle';
    return tree.parent_depth + tree.subtree > PROJECT_MAX_DEPTH ? 'too_deep' : undefined;
  }

  return {
    organization: () =>
      db
        .selectFrom('organizations')
        .select(['id', 'name'])
        .where('id', 'in', scopedOrganization)
        .executeTakeFirst(),
    workspace: () => scopedWorkspace.select(workspaceColumns).executeTakeFirst(),
    projects: () =>
      scopedProjects
        .select(projectColumns)
        .orderBy('is_default', 'desc')
        .orderBy('name')
        .orderBy('id')
        .execute(),

    async renameOrganization(name, userId) {
      const current = await db
        .selectFrom('organizations')
        .select(['id', 'name'])
        .where('id', 'in', scopedOrganization)
        .where((eb) =>
          eb.exists(
            eb
              .selectFrom('org_memberships')
              .select('user_id')
              .whereRef('org_memberships.org_id', '=', 'organizations.id')
              .where('user_id', '=', userId)
              .where('role', 'in', ['owner', 'admin']),
          ),
        )
        .forNoKeyUpdate()
        .executeTakeFirst();
      if (current === undefined) return undefined;
      const after = await db
        .updateTable('organizations')
        .set({ name })
        .where('id', '=', current.id)
        .returning(['id', 'name'])
        .executeTakeFirstOrThrow();
      return { before: current.name, after };
    },

    async renameWorkspace(name) {
      const current = await scopedWorkspace.select('name').forNoKeyUpdate().executeTakeFirst();
      if (current === undefined) return undefined;
      const after = await db
        .updateTable('workspaces')
        .set({ name })
        .where('id', '=', workspaceId)
        .returning(workspaceColumns)
        .executeTakeFirstOrThrow();
      return { before: current.name, after };
    },

    async createProject(name, parentId) {
      if (parentId !== undefined) {
        const refusal = await checkParent(undefined, parentId);
        if (refusal !== undefined) return { kind: refusal };
      }
      const project = await db
        .insertInto('projects')
        .values({
          id: `prj_${randomUUID()}`,
          workspace_id: workspaceId,
          name,
          parent_id: parentId ?? null,
        })
        .returning(projectColumns)
        .executeTakeFirstOrThrow();
      return { kind: 'created', project };
    },

    async moveProject(id, parentId) {
      const current = await scopedProjects
        .select(projectColumns)
        .where('id', '=', id)
        .forNoKeyUpdate()
        .executeTakeFirst();
      if (current === undefined) return { kind: 'missing' };
      // Already there: no write, so no audit row for a move that moved nothing.
      if (current.parent_id === parentId) return { kind: 'unchanged', project: current };
      if (current.is_default && parentId !== null) return { kind: 'default' };
      if (parentId !== null) {
        const refusal = await checkParent(id, parentId);
        if (refusal !== undefined) return { kind: refusal };
      }
      const after = await db
        .updateTable('projects')
        .set({ parent_id: parentId })
        .where('workspace_id', '=', workspaceId)
        .where('id', '=', id)
        .returning(projectColumns)
        .executeTakeFirstOrThrow();
      return { kind: 'moved', before: current.parent_id, after };
    },

    async renameProject(id, name) {
      const current = await scopedProjects
        .select('name')
        .where('id', '=', id)
        .forNoKeyUpdate()
        .executeTakeFirst();
      if (current === undefined) return undefined;
      const after = await db
        .updateTable('projects')
        .set({ name })
        .where('workspace_id', '=', workspaceId)
        .where('id', '=', id)
        .returning(projectColumns)
        .executeTakeFirstOrThrow();
      return { before: current.name, after };
    },

    async deleteProject(id) {
      // FOR UPDATE, unlike the renames: it must conflict with an assignment's KEY SHARE so the
      // occupied check sees it. The FK also protects assignments made outside the API.
      const project = await scopedProjects
        .select(['name', 'is_default'])
        .where('id', '=', id)
        .forUpdate()
        .executeTakeFirst();
      if (project === undefined) return { kind: 'missing' };
      if (project.is_default) return { kind: 'default' };
      // A new child holds KEY SHARE on its parent, so the FOR UPDATE above waits for it.
      const child = await scopedProjects
        .select('id')
        .where('parent_id', '=', id)
        .limit(1)
        .executeTakeFirst();
      if (child !== undefined) return { kind: 'has_children' };
      const workflow = await db
        .selectFrom('workflows')
        .select('id')
        .where('workspace_id', '=', workspaceId)
        .where('project_id', '=', id)
        .limit(1)
        .executeTakeFirst();
      if (workflow !== undefined) return { kind: 'occupied' };
      await db
        .deleteFrom('projects')
        .where('workspace_id', '=', workspaceId)
        .where('id', '=', id)
        .execute();
      return { kind: 'deleted', name: project.name };
    },

    async assignProject(workflowId, projectId) {
      const project = await scopedProjects
        .select('id')
        .where('id', '=', projectId)
        .forKeyShare()
        .executeTakeFirst();
      if (project === undefined) return undefined;
      const workflow = await db
        .selectFrom('workflows')
        .select('project_id')
        .where('workspace_id', '=', workspaceId)
        .where('id', '=', workflowId)
        .forNoKeyUpdate()
        .executeTakeFirst();
      if (workflow === undefined) return undefined;
      await db
        .updateTable('workflows')
        .set({ project_id: project.id })
        .where('workspace_id', '=', workspaceId)
        .where('id', '=', workflowId)
        .execute();
      return { before: workflow.project_id };
    },
  };
}
