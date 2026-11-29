// Tenancy (REQ-210, D-282). v2 ships one organization and one workspace (D1); the ids are fixed
// by migrations/0003_tenancy.sql.
export const DEFAULT_ORG_ID = 'org_default';
export const DEFAULT_WORKSPACE_ID = 'ws_default';

/**
 * The workspace an api request acts in. Scoped repositories read and change only that
 * workspace's rows; the worker drains every workspace's queue, so its repositories have none.
 */
export interface WorkspaceScope {
  readonly workspaceId: string;
}

export const DEFAULT_SCOPE: WorkspaceScope = { workspaceId: DEFAULT_WORKSPACE_ID };
