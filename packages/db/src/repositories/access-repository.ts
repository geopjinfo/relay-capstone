import { sql, type Kysely } from 'kysely';
import type {
  Database,
  GrantRoleColumn,
  ProjectCapColumn,
  WorkspaceRoleColumn,
} from '../schema/tables.js';
import type { OrgRoleColumn } from './org-repository.js';
import type { WorkspaceScope } from './tenancy.js';
import { lockWorkspaceMembers } from './workspace-membership-lock.js';

export type WorkspaceRole = WorkspaceRoleColumn;
export type GrantRole = GrantRoleColumn;
export type ProjectCap = ProjectCapColumn;
export type OrgRole = OrgRoleColumn;

/** One member's project grant, as the admin list shows it (REQ-451, D-1183). */
export interface ProjectGrant {
  readonly userId: string;
  readonly email: string;
  readonly role: ProjectCap;
}

export type ProjectGrantOutcome =
  'set' | 'unchanged' | 'not_member' | 'no_project' | 'privileged' | 'not_admin';

/** A member's role in one workspace and the workflows they were raised on (REQ-213). */
export interface WorkspaceAccess {
  readonly role: WorkspaceRole;
  /** Workflow id to the role a grant gives on it. */
  readonly grants: ReadonlyMap<string, GrantRole>;
  /**
   * Workflow id to the most the member may do on it, from project grants on its project or a
   * project above it; the lowest wins. Empty for most members.
   */
  readonly caps: ReadonlyMap<string, ProjectCap>;
}

export type GrantOutcome = 'granted' | 'not_member' | 'no_workflow';

export interface AccessRepository {
  /** The user's role and grants in the scope's workspace; null when they are not a member. */
  accessOf(userId: string): Promise<WorkspaceAccess | null>;
  /** The user's role in the scope workspace's org; null when they are not an org member. */
  orgRoleOf(userId: string): Promise<OrgRole | null>;
  /** The workflow a run belongs to, for a grant check; null when there is no such run. */
  workflowOfRun(runId: string): Promise<string | null>;
  /** The workflow an approval's run belongs to; null when there is no such approval. */
  workflowOfApproval(approvalId: string): Promise<string | null>;
  /** The operator's tool (`user-access`): makes the user a member, or changes their role. */
  setRole(userId: string, role: WorkspaceRole): Promise<void>;
  /**
   * Sign-in's group roles (REQ-472): under the membership lock, moves an existing member who is
   * not an owner to `role`. Never inserts. Answers the role it replaced, or null when nothing
   * changed (no membership, an owner, or already that role).
   */
  syncRole(userId: string, role: Exclude<WorkspaceRole, 'owner'>): Promise<WorkspaceRole | null>;
  /** Removes the membership and, by the foreign key, the member's grants. False if none. */
  removeMember(userId: string): Promise<boolean>;
  /** Raises a member on one workflow, replacing an earlier grant there. */
  grant(userId: string, workflowId: string, role: GrantRole): Promise<GrantOutcome>;
  /** False when the member had no grant on that workflow. */
  revokeGrant(userId: string, workflowId: string): Promise<boolean>;
  /** The project grants on one project, by email. */
  projectGrants(projectId: string): Promise<ProjectGrant[]>;
  /**
   * Narrows a member inside a project, replacing an earlier grant there. Refused for admins and
   * owners, and when `by` is no longer an admin or owner, both checked under the membership lock
   * so a concurrent role change can't slip between.
   */
  setProjectGrant(
    userId: string,
    projectId: string,
    role: ProjectCap,
    by: string,
  ): Promise<{ outcome: ProjectGrantOutcome; previous: ProjectCap | null }>;
  /**
   * Lifts a member's cap in a project. Like setting one, it first checks under the membership
   * lock that `by` is still an admin or owner, since lifting a cap widens access.
   */
  removeProjectGrant(
    userId: string,
    projectId: string,
    by: string,
  ): Promise<{ outcome: 'removed' | 'missing' | 'not_admin'; role: ProjectCap | null }>;
}

// Indexed by the cap rank capsOf's SQL computes, lowest first.
const CAPS: readonly ProjectCap[] = ['viewer', 'approver', 'editor'];

/**
 * Memberships and grants of one workspace. RLS holds the API to its transaction workspace.
 * The operator manages workflow grants and may also bootstrap workspace roles.
 */
export function createAccessRepository(
  db: Kysely<Database>,
  scope: WorkspaceScope,
): AccessRepository {
  const { workspaceId } = scope;
  async function writeMembership<T>(write: (executor: Kysely<Database>) => Promise<T>): Promise<T> {
    const locked = async (executor: Kysely<Database>) => {
      await lockWorkspaceMembers(executor, workspaceId);
      return write(executor);
    };
    return db.isTransaction ? locked(db) : db.transaction().execute(locked);
  }

  /**
   * Every workflow under a project the member has a grant on, with the lowest grant above it.
   * The walk goes down from each granted project; the nesting trigger keeps trees loop-free and
   * five deep, and the depth bound here only keeps a bad row from running away.
   */
  async function capsOf(userId: string): Promise<Map<string, ProjectCap>> {
    const { rows } = await sql<{ workflow_id: string; cap: number }>`
      WITH RECURSIVE capped (project_id, cap, depth) AS (
        SELECT g.project_id,
               CASE g.role WHEN 'viewer' THEN 0 WHEN 'approver' THEN 1 ELSE 2 END,
               1
        FROM project_grants g
        WHERE g.workspace_id = ${workspaceId} AND g.user_id = ${userId}
        UNION ALL
        SELECT p.id, c.cap, c.depth + 1 FROM projects p
        JOIN capped c ON p.parent_id = c.project_id AND p.workspace_id = ${workspaceId}
        WHERE c.depth < 6
      )
      SELECT w.id AS workflow_id, min(c.cap)::int AS cap
      FROM capped c
      JOIN workflows w ON w.project_id = c.project_id AND w.workspace_id = ${workspaceId}
      GROUP BY w.id`.execute(db);
    const caps = new Map<string, ProjectCap>();
    for (const row of rows) {
      const cap = CAPS[row.cap];
      if (cap !== undefined) caps.set(row.workflow_id, cap);
    }
    return caps;
  }

  /** Read after the membership lock, so a demotion committed since the hook ran is seen. */
  async function isAdmin(executor: Kysely<Database>, userId: string): Promise<boolean> {
    const caller = await executor
      .selectFrom('workspace_memberships')
      .select('role')
      .where('workspace_id', '=', workspaceId)
      .where('user_id', '=', userId)
      .executeTakeFirst();
    return caller?.role === 'admin' || caller?.role === 'owner';
  }

  return {
    async accessOf(userId) {
      // One statement: the membership, with each of its grants as a row (none gives one row).
      // An archived workspace has no members to act in it until it is restored (D-2143).
      const rows = await db
        .selectFrom('workspace_memberships as m')
        .innerJoin('workspaces as w', (j) =>
          j.onRef('w.id', '=', 'm.workspace_id').on('w.archived_at', 'is', null),
        )
        .leftJoin('workflow_grants as g', (j) =>
          j.onRef('g.workspace_id', '=', 'm.workspace_id').onRef('g.user_id', '=', 'm.user_id'),
        )
        .select(['m.role', 'g.workflow_id', 'g.role as grant_role'])
        .where('m.workspace_id', '=', workspaceId)
        .where('m.user_id', '=', userId)
        .execute();
      const first = rows[0];
      if (first === undefined) return null;
      const grants = new Map<string, GrantRole>();
      for (const r of rows) {
        if (r.workflow_id !== null && r.grant_role !== null)
          grants.set(r.workflow_id, r.grant_role);
      }
      return { role: first.role, grants, caps: await capsOf(userId) };
    },

    async orgRoleOf(userId) {
      const row = await db
        .selectFrom('org_memberships as m')
        .innerJoin('workspaces as w', 'w.org_id', 'm.org_id')
        .select('m.role')
        .where('w.id', '=', workspaceId)
        .where('m.user_id', '=', userId)
        .executeTakeFirst();
      return row?.role ?? null;
    },

    async workflowOfRun(runId) {
      const row = await db
        .selectFrom('runs')
        .select('workflow_id')
        .where('workspace_id', '=', workspaceId)
        .where('id', '=', runId)
        .executeTakeFirst();
      return row?.workflow_id ?? null;
    },

    async workflowOfApproval(approvalId) {
      const row = await db
        .selectFrom('approvals as a')
        .innerJoin('runs as r', 'r.id', 'a.run_id')
        .select('r.workflow_id')
        .where('a.workspace_id', '=', workspaceId)
        .where('r.workspace_id', '=', workspaceId)
        .where('a.id', '=', approvalId)
        .executeTakeFirst();
      return row?.workflow_id ?? null;
    },

    setRole: (userId, role) =>
      writeMembership(async (executor) => {
        await executor
          .insertInto('workspace_memberships')
          .values({ workspace_id: workspaceId, user_id: userId, role })
          .onConflict((oc) =>
            oc.columns(['workspace_id', 'user_id']).doUpdateSet({ role, updated_at: sql`now()` }),
          )
          .execute();
      }),

    syncRole: (userId, role) =>
      writeMembership(async (executor) => {
        // Read under the lock, so a removal or an owner transfer that committed first is seen.
        const current = await executor
          .selectFrom('workspace_memberships')
          .select('role')
          .where('workspace_id', '=', workspaceId)
          .where('user_id', '=', userId)
          .executeTakeFirst();
        if (current === undefined || current.role === 'owner' || current.role === role) return null;
        await executor
          .updateTable('workspace_memberships')
          .set({ role, updated_at: sql`now()` })
          .where('workspace_id', '=', workspaceId)
          .where('user_id', '=', userId)
          .where('role', '<>', 'owner')
          .execute();
        return current.role;
      }),

    removeMember: (userId) =>
      writeMembership(async (executor) => {
        const res = await executor
          .deleteFrom('workspace_memberships')
          .where('workspace_id', '=', workspaceId)
          .where('user_id', '=', userId)
          .executeTakeFirst();
        return Number(res.numDeletedRows) === 1;
      }),

    async grant(userId, workflowId, role) {
      // Checked in the insert itself, so a refused grant leaves the transaction usable.
      const res = await sql<{ inserted: number }>`
        INSERT INTO workflow_grants (workspace_id, workflow_id, user_id, role)
        SELECT ${workspaceId}, ${workflowId}, ${userId}, ${role}
        WHERE EXISTS (SELECT 1 FROM workspace_memberships
                      WHERE workspace_id = ${workspaceId} AND user_id = ${userId})
          AND EXISTS (SELECT 1 FROM workflows
                      WHERE workspace_id = ${workspaceId} AND id = ${workflowId})
        ON CONFLICT (workspace_id, user_id, workflow_id) DO UPDATE SET role = EXCLUDED.role
        RETURNING 1 AS inserted`.execute(db);
      if (res.rows.length === 1) return 'granted';
      const member = await db
        .selectFrom('workspace_memberships')
        .select('user_id')
        .where('workspace_id', '=', workspaceId)
        .where('user_id', '=', userId)
        .executeTakeFirst();
      return member === undefined ? 'not_member' : 'no_workflow';
    },

    async revokeGrant(userId, workflowId) {
      const res = await db
        .deleteFrom('workflow_grants')
        .where('workspace_id', '=', workspaceId)
        .where('user_id', '=', userId)
        .where('workflow_id', '=', workflowId)
        .executeTakeFirst();
      return Number(res.numDeletedRows) === 1;
    },
    projectGrants: (projectId) =>
      db
        .selectFrom('project_grants as g')
        .innerJoin('users as u', 'u.id', 'g.user_id')
        .select(['g.user_id as userId', 'u.email', 'g.role'])
        .where('g.workspace_id', '=', workspaceId)
        .where('g.project_id', '=', projectId)
        .orderBy('u.email')
        .execute(),

    setProjectGrant: (userId, projectId, role, by) =>
      writeMembership(async (executor) => {
        const member = await executor
          .selectFrom('workspace_memberships')
          .select('role')
          .where('workspace_id', '=', workspaceId)
          .where('user_id', '=', userId)
          .executeTakeFirst();
        // The hook read the caller's role before this lock; a demotion since then must win.
        if (!(await isAdmin(executor, by))) return { outcome: 'not_admin', previous: null };
        if (member === undefined) return { outcome: 'not_member', previous: null };
        if (member.role === 'admin' || member.role === 'owner')
          return { outcome: 'privileged', previous: null };
        // KEY SHARE: a delete of the project waits for this grant, then cascades it away.
        const project = await executor
          .selectFrom('projects')
          .select('id')
          .where('workspace_id', '=', workspaceId)
          .where('id', '=', projectId)
          .forKeyShare()
          .executeTakeFirst();
        if (project === undefined) return { outcome: 'no_project', previous: null };
        const before = await executor
          .selectFrom('project_grants')
          .select('role')
          .where('workspace_id', '=', workspaceId)
          .where('user_id', '=', userId)
          .where('project_id', '=', projectId)
          .executeTakeFirst();
        if (before?.role === role) return { outcome: 'unchanged', previous: role };
        await executor
          .insertInto('project_grants')
          .values({
            workspace_id: workspaceId,
            project_id: projectId,
            user_id: userId,
            role,
            created_by: by,
          })
          .onConflict((oc) =>
            oc
              .columns(['workspace_id', 'user_id', 'project_id'])
              .doUpdateSet({ role, created_by: by }),
          )
          .execute();
        return { outcome: 'set', previous: before?.role ?? null };
      }),

    removeProjectGrant: (userId, projectId, by) =>
      writeMembership(async (executor) => {
        if (!(await isAdmin(executor, by))) return { outcome: 'not_admin', role: null };
        const row = await executor
          .deleteFrom('project_grants')
          .where('workspace_id', '=', workspaceId)
          .where('user_id', '=', userId)
          .where('project_id', '=', projectId)
          .returning('role')
          .executeTakeFirst();
        return row === undefined
          ? { outcome: 'missing', role: null }
          : { outcome: 'removed', role: row.role };
      }),
  };
}
