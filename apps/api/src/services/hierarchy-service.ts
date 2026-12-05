import type {
  Organization,
  Project,
  ProjectGrant,
  ProjectGrantRole,
  ProjectGrants,
  Projects,
  Workspace,
} from '@relay/contract';
import type {
  AccessRepository,
  AuditRepository,
  HierarchyRepository,
  ParentRefusal,
  UnitOfWork,
} from '@relay/db';
import type { AuditSource } from '../lib/audit-source.js';
import type { Actor } from '../lib/permissions.js';
import { recordAudit, type AuditedAction } from './audit.js';
import { fail, ok, type Result } from './result.js';

export interface HierarchyRepos {
  readonly hierarchy: HierarchyRepository;
  readonly audit: Pick<AuditRepository, 'append'>;
  readonly access: Pick<
    AccessRepository,
    'projectGrants' | 'setProjectGrant' | 'removeProjectGrant'
  >;
}

type Session = Extract<Actor, { kind: 'session' }>;

export interface HierarchyService {
  organization(actor: Actor | undefined): Promise<Result<Organization>>;
  workspace(actor: Actor | undefined): Promise<Result<Workspace>>;
  projects(actor: Actor | undefined): Promise<Result<Projects>>;
  renameOrganization(
    actor: Actor | undefined,
    source: AuditSource,
    name: string,
  ): Promise<Result<Organization>>;
  renameWorkspace(
    actor: Actor | undefined,
    source: AuditSource,
    name: string,
  ): Promise<Result<Workspace>>;
  createProject(
    actor: Actor | undefined,
    source: AuditSource,
    name: string,
    parentId?: string,
  ): Promise<Result<Project>>;
  /** Rename, move (a null parent is the root), or both, each audited on its own (REQ-451). */
  updateProject(
    actor: Actor | undefined,
    source: AuditSource,
    projectId: string,
    change: { readonly name?: string; readonly parentId?: string | null },
  ): Promise<Result<Project>>;
  deleteProject(
    actor: Actor | undefined,
    source: AuditSource,
    projectId: string,
  ): Promise<Result<undefined>>;
  assignProject(
    actor: Actor | undefined,
    source: AuditSource,
    workflowId: string,
    projectId: string,
  ): Promise<Result<undefined>>;
  /** The project grants on one project (REQ-451, D-1183). */
  projectGrants(actor: Actor | undefined, projectId: string): Promise<Result<ProjectGrants>>;
  /** Narrows a member below admin inside a project, replacing an earlier grant there. */
  setProjectGrant(
    actor: Actor | undefined,
    source: AuditSource,
    projectId: string,
    userId: string,
    role: ProjectGrantRole,
  ): Promise<Result<ProjectGrant>>;
  removeProjectGrant(
    actor: Actor | undefined,
    source: AuditSource,
    projectId: string,
    userId: string,
  ): Promise<Result<undefined>>;
}

const notFound = () => fail('not_found', 'Resource not found in this workspace');
const platform = (action: string, targetType: string, targetId: string) =>
  ({ area: 'platform', action, targetType, targetId }) as const;
const renamed = (before: string, after: string) => ({ name: { before, after } });

function parentRefused(refusal: ParentRefusal) {
  switch (refusal) {
    case 'missing_parent':
      return fail('not_found', 'Parent project not found in this workspace');
    case 'cycle':
      return fail('project_move_invalid', 'A project cannot go inside itself or its own projects');
    case 'too_deep':
      return fail('project_move_invalid', 'Projects nest at most five levels deep');
  }
}

/**
 * Session-only hierarchy reads and writes, each in one transaction scoped to the session's
 * workspace. Every write appends its audit row last, in the same transaction (REQ-215).
 */
export function createHierarchyService(deps: {
  readonly uow: (workspaceId: string) => UnitOfWork<HierarchyRepos>;
}): HierarchyService {
  // Keys and the demo token carry no user, and the routes add no key scope (D-900).
  function inSession<T>(
    actor: Actor | undefined,
    run: (repos: HierarchyRepos, session: Session) => Promise<Result<T>>,
  ): Promise<Result<T>> {
    if (actor?.kind !== 'session') {
      return Promise.resolve(fail('forbidden', 'A signed-in session is required'));
    }
    return deps.uow(actor.workspaceId).transaction((repos) => run(repos, actor));
  }

  async function audited<T>(
    repos: HierarchyRepos,
    source: AuditSource,
    value: T,
    action: AuditedAction,
  ): Promise<Result<T>> {
    await recordAudit(repos.audit, source, action);
    return ok(value);
  }

  return {
    organization: (actor) =>
      inSession(actor, async ({ hierarchy }) => {
        const org = await hierarchy.organization();
        return org === undefined ? notFound() : ok(org);
      }),

    workspace: (actor) =>
      inSession(actor, async ({ hierarchy }) => {
        const workspace = await hierarchy.workspace();
        return workspace === undefined ? notFound() : ok(workspace);
      }),

    projects: (actor) =>
      inSession(actor, async ({ hierarchy }) => ok({ projects: await hierarchy.projects() })),

    renameOrganization: (actor, source, name) =>
      inSession(actor, async (repos, session) => {
        const result = await repos.hierarchy.renameOrganization(name, session.userId);
        if (result === undefined) {
          return fail('forbidden', 'An organization owner or admin is required');
        }
        return audited(repos, source, result.after, {
          ...platform('organization_renamed', 'organization', result.after.id),
          summary: renamed(result.before, result.after.name),
        });
      }),

    renameWorkspace: (actor, source, name) =>
      inSession(actor, async (repos) => {
        const result = await repos.hierarchy.renameWorkspace(name);
        if (result === undefined) return notFound();
        return audited(repos, source, result.after, {
          ...platform('workspace_renamed', 'workspace', result.after.id),
          summary: renamed(result.before, result.after.name),
        });
      }),

    createProject: (actor, source, name, parentId) =>
      inSession(actor, async (repos) => {
        const created = await repos.hierarchy.createProject(name, parentId);
        if (created.kind !== 'created') return parentRefused(created.kind);
        const { project } = created;
        return audited(repos, source, project, {
          ...platform('project_created', 'project', project.id),
          summary:
            project.parent_id === null
              ? { name: project.name }
              : { name: project.name, parent_id: project.parent_id },
        });
      }),

    updateProject: (actor, source, projectId, change) =>
      inSession(actor, async (repos) => {
        if (change.name === undefined && change.parentId === undefined) {
          return fail('invalid_request', 'Send a name, a parent_id, or both');
        }
        let project: Project | undefined;
        if (change.parentId !== undefined) {
          const moved = await repos.hierarchy.moveProject(projectId, change.parentId);
          switch (moved.kind) {
            case 'missing':
              return notFound();
            case 'default':
              return fail('project_move_invalid', 'The default project stays at the root');
            case 'unchanged':
              project = moved.project;
              break;
            case 'moved':
              project = moved.after;
              await recordAudit(repos.audit, source, {
                ...platform('project_moved', 'project', projectId),
                summary: { parent_id: { before: moved.before, after: change.parentId } },
              });
              break;
            case 'missing_parent':
            case 'cycle':
            case 'too_deep':
              return parentRefused(moved.kind);
          }
        }
        if (change.name !== undefined) {
          const result = await repos.hierarchy.renameProject(projectId, change.name);
          if (result === undefined) return notFound();
          project = result.after;
          await recordAudit(repos.audit, source, {
            ...platform('project_renamed', 'project', projectId),
            summary: renamed(result.before, result.after.name),
          });
        }
        return project === undefined ? notFound() : ok(project);
      }),

    deleteProject: (actor, source, projectId) =>
      inSession(actor, async (repos) => {
        const result = await repos.hierarchy.deleteProject(projectId);
        switch (result.kind) {
          case 'missing':
            return notFound();
          case 'default':
            return fail('project_not_deletable', 'The default project cannot be deleted');
          case 'occupied':
            return fail('project_not_deletable', 'The project still contains workflows');
          case 'has_children':
            return fail('project_not_deletable', 'The project still contains projects');
          case 'deleted':
            return audited(repos, source, undefined, {
              ...platform('project_deleted', 'project', projectId),
              summary: { name: result.name },
            });
        }
      }),

    assignProject: (actor, source, workflowId, projectId) =>
      inSession(actor, async (repos) => {
        const result = await repos.hierarchy.assignProject(workflowId, projectId);
        if (result === undefined) return notFound();
        return audited(repos, source, undefined, {
          area: 'workflows',
          action: 'workflow_project_set',
          targetType: 'workflow',
          targetId: workflowId,
          summary: { project_id: { before: result.before, after: projectId } },
        });
      }),
    projectGrants: (actor, projectId) =>
      inSession(actor, async ({ hierarchy, access }) => {
        const projects = await hierarchy.projects();
        if (!projects.some((p) => p.id === projectId)) return notFound();
        const grants = await access.projectGrants(projectId);
        return ok({
          grants: grants.map((g) => ({ user_id: g.userId, email: g.email, role: g.role })),
        });
      }),

    setProjectGrant: (actor, source, projectId, userId, role) =>
      inSession(actor, async (repos, session) => {
        const set = await repos.access.setProjectGrant(userId, projectId, role, session.userId);
        switch (set.outcome) {
          case 'not_admin':
            return fail('forbidden', 'An admin or owner is required');
          case 'not_member':
            return fail('not_found', 'Member not found in this workspace');
          case 'no_project':
            return notFound();
          case 'privileged':
            return fail(
              'project_grant_invalid',
              'Admins and owners manage grants, so a project grant cannot narrow them',
            );
          case 'unchanged':
          case 'set': {
            const granted = (await repos.access.projectGrants(projectId)).find(
              (g) => g.userId === userId,
            );
            if (granted === undefined) return notFound();
            const result = { user_id: userId, email: granted.email, role: granted.role };
            // Setting the role a member already has changes nothing, so it leaves no audit row.
            if (set.outcome === 'unchanged') return ok(result);
            await recordAudit(repos.audit, source, {
              area: 'members',
              action: 'project_grant_set',
              targetType: 'project',
              targetId: projectId,
              summary: { user_id: userId, role: { before: set.previous, after: role } },
            });
            return ok(result);
          }
        }
      }),

    removeProjectGrant: (actor, source, projectId, userId) =>
      inSession(actor, async (repos, session) => {
        const removed = await repos.access.removeProjectGrant(userId, projectId, session.userId);
        switch (removed.outcome) {
          case 'not_admin':
            return fail('forbidden', 'An admin or owner is required');
          case 'missing':
            return notFound();
          case 'removed':
            return audited(repos, source, undefined, {
              area: 'members',
              action: 'project_grant_removed',
              targetType: 'project',
              targetId: projectId,
              summary: { user_id: userId, role: removed.role },
            });
        }
      }),
  };
}
