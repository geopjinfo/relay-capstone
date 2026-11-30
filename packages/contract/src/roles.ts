import { z } from 'zod';

/**
 * A member's role in a workspace (REQ-213), highest first. Each role holds every right of the
 * roles after it: viewers read, approvers also decide approvals, editors also change, publish,
 * trigger and cancel, admins also manage API keys. Owners hold what admins do; the rights only
 * an owner has (the last owner can't leave, REQ-435) come with member management.
 */
export const WORKSPACE_ROLES = ['owner', 'admin', 'editor', 'approver', 'viewer'] as const;
export const WorkspaceRole = z.enum(WORKSPACE_ROLES);
export type WorkspaceRole = z.infer<typeof WorkspaceRole>;

/** The roles a per-workflow grant may raise a member to on one workflow (REQ-213). */
export const GRANT_ROLES = ['editor', 'approver'] as const;
export const GrantRole = z.enum(GRANT_ROLES);
export type GrantRole = z.infer<typeof GrantRole>;
