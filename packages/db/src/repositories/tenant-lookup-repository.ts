import { sql, type Kysely } from 'kysely';
import type { Database } from '../schema/tables.js';

/**
 * Lookups for routes that arrive with no session (REQ-713): each returns only the workspace the
 * named thing belongs to, through an owner's function, so the api's role needs no read on the
 * table itself. Null when nothing has that id.
 */
export interface TenantLookupRepository {
  workspaceOfWorkflow(workflowId: string): Promise<string | null>;
  /** Every workspace id, sorted, for multi mode's per-workspace background loops (REQ-715). */
  workspaceIds(): Promise<readonly string[]>;
  /** The same without archived workspaces, for loops that start new work (D-2143). */
  activeWorkspaceIds(): Promise<readonly string[]>;
  /** A Slack or Teams approval press names its run (REQ-713 part two). */
  workspaceOfRun(runId: string): Promise<string | null>;
  /** A sample capture URL's token, as its SHA-256. */
  workspaceOfCapture(tokenHash: Buffer): Promise<string | null>;
  /** An invitation's token, as its SHA-256. */
  workspaceOfInvite(tokenSha256: Buffer): Promise<string | null>;
  /** How many orgs the install holds, for single mode's startup check (REQ-783). */
  orgCount(): Promise<number>;
  /**
   * Whether a user may sign in on a password alone as the shared demo account (REQ-719): a member
   * of some workspace, admin or owner of none, and of no org. Read before any workspace is named.
   */
  passwordOnlyAllowed(userId: string): Promise<boolean>;
}

export function createTenantLookupRepository(db: Kysely<Database>): TenantLookupRepository {
  return {
    async workspaceOfWorkflow(workflowId) {
      const res = await sql<{
        ws: string | null;
      }>`SELECT relay_workflow_workspace(${workflowId}) AS ws`.execute(db);
      return res.rows[0]?.ws ?? null;
    },
    async workspaceIds() {
      const res = await sql<{ id: string }>`SELECT relay_workspace_ids() AS id`.execute(db);
      return res.rows.map((r) => r.id);
    },
    async activeWorkspaceIds() {
      const res = await sql<{ id: string }>`SELECT relay_active_workspace_ids() AS id`.execute(db);
      return res.rows.map((r) => r.id);
    },
    async workspaceOfRun(runId) {
      const res = await sql<{
        ws: string | null;
      }>`SELECT relay_run_workspace(${runId}) AS ws`.execute(db);
      return res.rows[0]?.ws ?? null;
    },
    async workspaceOfCapture(tokenHash) {
      const res = await sql<{
        ws: string | null;
      }>`SELECT relay_capture_workspace(${tokenHash}) AS ws`.execute(db);
      return res.rows[0]?.ws ?? null;
    },
    async workspaceOfInvite(tokenSha256) {
      const res = await sql<{
        ws: string | null;
      }>`SELECT relay_invite_workspace(${tokenSha256}) AS ws`.execute(db);
      return res.rows[0]?.ws ?? null;
    },
    async orgCount() {
      const res = await sql<{ n: string }>`SELECT relay_org_count() AS n`.execute(db);
      return Number(res.rows[0]?.n ?? 0);
    },
    async passwordOnlyAllowed(userId) {
      const res = await sql<{
        ok: boolean;
      }>`SELECT relay_password_only_allowed(${userId}) AS ok`.execute(db);
      return res.rows[0]?.ok === true;
    },
  };
}
