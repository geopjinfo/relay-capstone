import { sql, type Kysely } from 'kysely';
import type { Database, GrantRoleColumn, WorkspaceRoleColumn } from '../schema/tables.js';
import type { WorkspaceScope } from './tenancy.js';
import { lockWorkspaceMembers } from './workspace-membership-lock.js';

export type WorkspaceRole = WorkspaceRoleColumn;
export type GrantRole = GrantRoleColumn;

/** A member's role in one workspace and the workflows they were raised on (REQ-213). */
export interface WorkspaceAccess {
  readonly role: WorkspaceRole;
  /** Workflow id to the role a grant gives on it. */
  readonly grants: ReadonlyMap<string, GrantRole>;
}

export type GrantOutcome = 'granted' | 'not_member' | 'no_workflow';

export interface AccessRepository {
  /** The user's role and grants in the scope's workspace; null when they are not a member. */
  accessOf(userId: string): Promise<WorkspaceAccess | null>;
  /** The workflow a run belongs to, for a grant check; null when there is no such run. */
  workflowOfRun(runId: string): Promise<string | null>;
  /** The workflow an approval's run belongs to; null when there is no such approval. */
  workflowOfApproval(approvalId: string): Promise<string | null>;
  /** The operator's tool (`user-access`): makes the user a member, or changes their role. */
  setRole(userId: string, role: WorkspaceRole): Promise<void>;
  /** Removes the membership and, by the foreign key, the member's grants. False if none. */
  removeMember(userId: string): Promise<boolean>;
  /** Raises a member on one workflow, replacing an earlier grant there. */
  grant(userId: string, workflowId: string, role: GrantRole): Promise<GrantOutcome>;
  /** False when the member had no grant on that workflow. */
  revokeGrant(userId: string, workflowId: string): Promise<boolean>;
}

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

  return {
    async accessOf(userId) {
      // One statement: the membership, with each of its grants as a row (none gives one row).
      const rows = await db
        .selectFrom('workspace_memberships as m')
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
      return { role: first.role, grants };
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
  };
}
