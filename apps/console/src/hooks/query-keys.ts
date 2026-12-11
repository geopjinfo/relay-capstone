import type { RunStatus } from '@relay/contract';
import type { Query } from '@tanstack/react-query';
import type { RunListParams } from '../api/endpoints.js';

export const ATTENTION_RUN_STATUSES = [
  'failed',
  'cancelled',
] as const satisfies readonly RunStatus[];

/** Every cache key in one place, so a mutation can invalidate by prefix (REQ-036). */
export const queryKeys = {
  catalog: () => ['catalog'] as const,
  /** The org's Stripe billing (REQ-774). */
  billing: () => ['billing'] as const,
  /** The prices the interval toggle offers (REQ-771). */
  billingPrices: () => ['billing', 'prices'] as const,
  /** A workflow's saved test cases (REQ-337). */
  testCases: (workflowId: string) => ['test-cases', workflowId] as const,
  /** The builder's saved trigger samples and pins (REQ-334, REQ-335). */
  testData: (workflowId: string) => ['test-data', workflowId] as const,
  /** Failed runs grouped by error (REQ-238, D-2275), per window and workflow. */
  failureGroups: (from: string, workflowId: string) =>
    ['failure-groups', from, workflowId] as const,
  /** Under testData, so saving a sample or pin in the Test panel refreshes the picker's too. */
  pickerSamples: (workflowId: string) => ['test-data', workflowId, 'picker'] as const,
  /** Run now's trigger samples (D-2168); under testData, so a saved sample shows there too. */
  runNowSamples: (workflowId: string) => ['test-data', workflowId, 'run-now'] as const,
  /** One capture session's status (REQ-336), polled while it waits. */
  sampleCapture: (workflowId: string, captureId: string) =>
    ['sample-capture', workflowId, captureId] as const,
  /**
   * By the definition's JSON, made once per check rather than hashed from the object on every
   * render; undo back to a checked definition still reads the cache.
   */
  validate: (definitionJson: string) => ['workflow-validate', definitionJson] as const,
  /** The builder draft (REQ-314) a description writes (REQ-562). */
  builderDraft: (workflowId: string) => ['builder-draft', workflowId] as const,
  workflows: () => ['workflows'] as const,
  workflow: (workflowId: string) => ['workflows', workflowId] as const,
  /** A source's undo handler (REQ-583), or null when none has its id. Its own writes refresh it. */
  undoHandler: (handlerId: string) => ['undo-handler', handlerId] as const,
  workflowPages: () => ['workflow-pages'] as const,
  // Under workflows, so loading or removing examples refreshes the tags with the lists.
  examples: () => ['workflows', 'examples'] as const,
  /** Under workflowPages, so anything that refreshes the list refreshes a project's too. */
  folderPages: (projectId: string, nested: boolean) =>
    ['workflow-pages', 'folder', projectId, nested] as const,
  projects: () => ['projects'] as const,
  /** Under projects, so a tree refresh also rereads any open access list. */
  projectGrants: (projectId: string) => ['projects', 'grants', projectId] as const,
  allWorkflowStats: () => ['workflow-stats'] as const,
  workflowStats: (workflowId: string | null, hourly = false) =>
    ['workflow-stats', workflowId, hourly] as const,
  aiHealth: (workflowId: string) => ['ai-health', workflowId] as const,
  versions: (workflowId: string) => ['workflow-versions', workflowId] as const,
  workflowDiffs: (workflowId: string) => ['workflow-diff', workflowId] as const,
  // Its own root: a version never changes, so the history's refreshes must not read it again.
  workflowVersion: (workflowId: string, version: number) =>
    ['workflow-version', workflowId, version] as const,
  /** Review threads on one step (REQ-331); under the workflow's prefix of its own. */
  stepComments: (workflowId: string, nodeId: string) =>
    ['step-comments', workflowId, nodeId] as const,
  workflowDiff: (workflowId: string, from: string, to: string) =>
    ['workflow-diff', workflowId, from, to] as const,
  runs: () => ['runs'] as const,
  runList: (workflowId: string | null, filters: Omit<RunListParams, 'workflowId' | 'cursor'>) =>
    [
      'runs',
      'list',
      workflowId,
      filters.status ?? [],
      filters.idPrefix ?? null,
      filters.trigger ?? null,
      filters.createdFrom ?? null,
      filters.retrying ?? false,
      filters.minDurationMs ?? null,
    ] as const,
  olderRuns: (workflowId: string | null, from: string | null, filters = '') =>
    ['runs', 'older', workflowId, from, filters] as const,
  runCounts: (from: string) => ['runs', 'counts', from] as const,
  run: (runId: string) => ['runs', 'detail', runId] as const,
  // Its own root: refetching or invalidating runs must not read the version again.
  runVersion: (runId: string) => ['run-version', runId] as const,
  // Keyed by the step's attempt and status too, so a live trace change reads it again.
  stepRetries: (runId: string, stepSeq: number, attempt: number, status: string) =>
    ['step-retries', runId, stepSeq, attempt, status] as const,
  rerunPreview: (runId: string) => ['runs', 'rerun-preview', runId] as const,
  // Under 'runs', so a decision's invalidation reads the chain again.
  approvalReceipts: (runId: string, decided: number) =>
    ['runs', 'approval-receipts', runId, decided] as const,
  // Under 'runs' and keyed by the run's poll, so each poll of a waiting run reads it again.
  runWaitReason: (runId: string, polledAt: number) =>
    ['runs', 'wait-reason', runId, polledAt] as const,
  overviewStats: (range: string) => ['runs', 'overview-stats', range] as const,
  overviewPrevious: (range: string, from: string) =>
    ['runs', 'overview-previous', range, from] as const,
  overviewRuns: (filter: string) => ['runs', 'overview', filter] as const,
  // Under 'runs', so a trigger or cancel that refreshes runs refreshes the workflow page's list too.
  workflowRecentRuns: (workflowId: string) => ['runs', 'workflow-recent', workflowId] as const,
  approvals: () => ['approvals'] as const,
  pendingApprovals: () => ['approvals', 'pending'] as const,
  approvalInbox: (status: string | null) => ['approvals', 'inbox', status] as const,
  approvalInboxOlder: (status: string | null, from: string | null) =>
    ['approvals', 'inbox-older', status, from] as const,
  approval: (approvalId: string) => ['approvals', 'detail', approvalId] as const,
  overviewApprovals: () => ['approvals', 'overview'] as const,
  approvalSla: () => ['approvals', 'sla'] as const,
  // Outside the approvals prefix: a decision refetches the gates, not 30 days of medians.
  approvalStats: () => ['approval-stats'] as const,
  /** One decided status's first page, for the getting-started list (REQ-365). */
  gettingStartedApprovals: (status: string) => ['approvals', 'getting-started', status] as const,
  runSummary: (runId: string) => ['runs', 'summary', runId] as const,
  runStep: (runId: string, stepSeq: number) => ['runs', 'step', runId, stepSeq] as const,
  flags: () => ['ops', 'flags'] as const,
  adminSettings: () => ['admin', 'settings'] as const,
  adminFeatures: () => ['admin', 'features'] as const,
  adminFeaturesAccess: () => ['admin', 'features', 'access'] as const,
  retention: () => ['admin', 'retention'] as const,
  runtimeSettings: () => ['settings', 'runtime'] as const,
  settingHistory: (key: string) => ['settings', 'runtime', key, 'history'] as const,
  members: () => ['admin', 'members'] as const,
  workspaceSetup: (userId: string) => ['workspace', 'setup', userId] as const,
  apiKeys: () => ['api-keys'] as const,
  secrets: () => ['secrets'] as const,
  secret: (name: string) => ['secrets', name] as const,
  secretBindings: (workflowId: string) => ['workflows', workflowId, 'secret-bindings'] as const,
  webhooks: () => ['webhooks'] as const,
  teamsConversations: () => ['teams', 'conversations'] as const,
  webhookDeliveries: (id: string, state: string) => ['webhooks', id, 'deliveries', state] as const,
  publishedTriggers: () => ['workflow-pages', 'published-triggers'] as const,
  schedule: (id: string) => ['workflows', id, 'schedule'] as const,
  audit: () => ['audit'] as const,
  auditList: (query: string) => ['audit', 'list', query] as const,
  orgAuditList: (query: string) => ['audit', 'org', query] as const,
  auditVerify: (from: string) => ['audit', 'verify', from] as const,
  aiRequests: (query: string) => ['ai', 'requests', query] as const,
  aiCapture: () => ['ai', 'capture'] as const,
  aiSpend: (query: string) => ['ai', 'spend', query] as const,
  // Its own root, so no spend-wide invalidation re-reads it while the publish dialog is open.
  publishCost: (workflowId: string) => ['publish-cost', workflowId] as const,
  evalSuites: () => ['ai', 'evals', 'suites'] as const,
  evalSuite: (name: string) => ['ai', 'evals', 'suites', name] as const,
  evalRuns: (suite: string) => ['ai', 'evals', 'runs', suite] as const,
  evalRun: (id: string) => ['ai', 'evals', 'run', id] as const,
  evalSchedule: (suite: string) => ['ai', 'evals', 'schedule', suite] as const,
  evalCompare: (id: string, against: string) => ['ai', 'evals', 'compare', id, against] as const,
  organization: () => ['organization'] as const,
  templates: () => ['templates'] as const,
  template: (id: string) => ['templates', id] as const,
  aiConnections: () => ['ai', 'connections'] as const,
  aiConnectionHealth: () => ['ai', 'connection-health'] as const,
  aiBudgets: () => ['ai', 'budgets'] as const,
  builderLayout: (workflowId: string) => ['workflows', workflowId, 'builder'] as const,
  integrations: () => ['integrations'] as const,
  integration: (name: string) => ['integrations', name] as const,
  integrationOperation: (name: string, operation: string, version: number) =>
    ['integrations', name, 'operations', operation, version] as const,
  integrationDiff: (name: string, from: number | null, to: number | null) =>
    ['integrations', name, 'diff', from, to] as const,
  knowledgeBases: () => ['knowledge-bases'] as const,
  knowledgeBase: (name: string) => ['knowledge-bases', name] as const,
  kbDocuments: (name: string) => ['knowledge-bases', name, 'documents'] as const,
  aiRoutes: () => ['ai', 'routes'] as const,
  aiRoute: (alias: string) => ['ai', 'routes', alias] as const,
  aiRouteGates: () => ['ai', 'route-gates'] as const,
  aiModels: (connectionId: string) => ['ai', 'connections', connectionId, 'models'] as const,
  aiRunKey: () => ['ai', 'run-key'] as const,
  aiDefaultRoute: () => ['ai', 'default-route'] as const,
  aiGatewayKeys: () => ['ai', 'gateway-keys'] as const,
  /** What sign-up offers on this install (REQ-720). */
  authOptions: () => ['auth-options'] as const,
  invitePreview: (token: string) => ['invite-preview', token] as const,
  /** The switcher's orgs and workspaces (REQ-731): any membership change refreshes it. */
  myOrgs: () => ['me', 'orgs'] as const,
  account: () => ['account'] as const,
  /** The person's own data exports (REQ-726). Not under `account`, so account edits don't reread it. */
  accountExports: () => ['account-exports'] as const,
  /** Single mode's join policy (REQ-729). */
  accessPolicy: () => ['settings', 'access'] as const,
  /** Under one org, so leaving or switching orgs can drop all of them by prefix. */
  orgUsage: (org: string) => ['orgs', org, 'usage'] as const,
  orgAccessPolicy: (org: string) => ['orgs', org, 'access'] as const,
  orgMembers: (org: string) => ['orgs', org, 'members'] as const,
  orgWorkspaces: (org: string) => ['orgs', org, 'workspaces'] as const,
  orgSso: (org: string) => ['orgs', org, 'sso'] as const,
  /** The org's support-access grants (REQ-781). */
  supportGrants: () => ['support-access'] as const,
  /** The platform operator's views (REQ-780, REQ-781), all under one prefix. */
  operator: () => ['operator'] as const,
  isOperator: () => ['operator', 'probe'] as const,
  operatorOrgs: (cursor: string | null) => ['operator', 'orgs', 'list', cursor] as const,
  operatorOrg: (orgId: string) => ['operator', 'orgs', orgId] as const,
  operatorGrantHistory: (orgId: string) => ['operator', 'grants', orgId] as const,
  /** Apart from the org's own key, so a change to the org never re-reads (and re-audits) these. */
  supportWorkflows: (orgId: string) => ['operator', 'support', orgId, 'workflows'] as const,
  supportRuns: (orgId: string) => ['operator', 'support', orgId, 'runs'] as const,
  supportRun: (orgId: string, workspaceId: string, runId: string) =>
    ['operator', 'support', orgId, 'run', workspaceId, runId] as const,
};

/**
 * For cache-wide resets: the operator's reads belong to the install, not the workspace, and each
 * support read writes audit rows in the tenant's workspaces, so a workspace switch leaves them be.
 */
export function outsideOperator(query: Query): boolean {
  return query.queryKey[0] !== queryKeys.operator()[0];
}
