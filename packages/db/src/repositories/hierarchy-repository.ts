import { randomUUID } from 'node:crypto';
import type { Kysely } from 'kysely';
import type { Database } from '../schema/tables.js';

const workspaceColumns = ['id', 'org_id', 'name'] as const;
const projectColumns = ['id', 'workspace_id', 'name', 'is_default'] as const;

/** A rename's result, with the old name for the audit row. */
export interface Renamed<T> {
  readonly before: string;
  readonly after: T;
}

export type ProjectDeletion =
  | { readonly kind: 'missing' | 'default' | 'occupied' }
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
  readonly is_default: boolean;
}

/** The active workspace's hierarchy; RLS holds the api role to the same workspace (REQ-448). */
export interface HierarchyRepository {
  organization(): Promise<OrganizationRow | undefined>;
  workspace(): Promise<WorkspaceRow | undefined>;
  projects(): Promise<ProjectRow[]>;
  /** Undefined unless `userId` is an owner or admin of the workspace's organization. */
  renameOrganization(name: string, userId: string): Promise<Renamed<OrganizationRow> | undefined>;
  renameWorkspace(name: string): Promise<Renamed<WorkspaceRow> | undefined>;
  createProject(name: string): Promise<ProjectRow>;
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

    createProject: (name) =>
      db
        .insertInto('projects')
        .values({ id: `prj_${randomUUID()}`, workspace_id: workspaceId, name })
        .returning(projectColumns)
        .executeTakeFirstOrThrow(),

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
