import { GRANT_ROLES, WORKSPACE_ROLES, type GrantRole, type WorkspaceRole } from '@relay/contract';

const isWorkspaceRole = (v: string): v is WorkspaceRole => WORKSPACE_ROLES.some((r) => r === v);
const isGrantRole = (v: string): v is GrantRole => GRANT_ROLES.some((r) => r === v);

export type AccessCommand =
  | { readonly kind: 'role'; readonly role: WorkspaceRole }
  | { readonly kind: 'remove' }
  | { readonly kind: 'grant'; readonly workflowId: string; readonly role: GrantRole }
  | { readonly kind: 'revoke'; readonly workflowId: string };

/** Exactly one change per run, so a typo can't do two things. */
export function parseAccessCommand(values: {
  readonly role?: string | undefined;
  readonly remove?: boolean | undefined;
  readonly workflow?: string | undefined;
  readonly grant?: string | undefined;
  readonly revoke?: boolean | undefined;
}): AccessCommand | null {
  const chosen = [
    values.role !== undefined,
    values.remove === true,
    values.grant !== undefined,
    values.revoke === true,
  ].filter(Boolean).length;
  if (chosen !== 1) return null;
  const onWorkflow = values.grant !== undefined || values.revoke === true;
  if (onWorkflow !== (values.workflow !== undefined)) return null;
  if (values.role !== undefined) {
    return isWorkspaceRole(values.role) ? { kind: 'role', role: values.role } : null;
  }
  if (values.remove === true) return { kind: 'remove' };
  if (values.workflow === undefined) return null;
  if (values.grant !== undefined) {
    return isGrantRole(values.grant)
      ? { kind: 'grant', workflowId: values.workflow, role: values.grant }
      : null;
  }
  return { kind: 'revoke', workflowId: values.workflow };
}
