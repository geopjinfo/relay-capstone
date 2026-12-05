import { z } from 'zod';

/**
 * A member's role in a workspace (REQ-213), highest first. Each role holds every right of the
 * roles after it: viewers read, approvers also decide approvals, editors also change, publish,
 * trigger and cancel, admins also manage API keys and non-owner members. Only owners can
 * change workspace ownership, and the last owner cannot leave (REQ-435).
 */
export const WORKSPACE_ROLES = ['owner', 'admin', 'editor', 'approver', 'viewer'] as const;
export const WorkspaceRole = z.enum(WORKSPACE_ROLES);
export type WorkspaceRole = z.infer<typeof WorkspaceRole>;

/** The roles a per-workflow grant may raise a member to on one workflow (REQ-213). */
export const GRANT_ROLES = ['editor', 'approver'] as const;
export const GrantRole = z.enum(GRANT_ROLES);
export type GrantRole = z.infer<typeof GrantRole>;

/**
 * The most a project grant lets a member do inside a project and the projects below it
 * (REQ-451). It narrows a workspace role and never raises one; admins and owners can't get one.
 */
export const PROJECT_GRANT_ROLES = ['editor', 'approver', 'viewer'] as const;
export const ProjectGrantRole = z.enum(PROJECT_GRANT_ROLES);
export type ProjectGrantRole = z.infer<typeof ProjectGrantRole>;
