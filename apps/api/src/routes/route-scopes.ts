import type { Cache } from '@relay/platform';
import { ANY_KEY, KEY_SCOPE, NO_KEY, type Action, type KeyScope } from '../lib/permissions.js';

export { ANY_KEY, NO_KEY };
export type RouteScope = KeyScope;

/**
 * What a route acts on, so the hook knows which resource to check (REQ-213): the workspace, or
 * the workflow named by the route's `:workflowId`, or the workflow of its `:runId` or
 * `:approvalId`. A per-workflow grant counts only on the last three. `runs` acts on runs a
 * filter picks across workflows, so a session that a project grant narrows can't use it
 * (REQ-451, D-1183): the filter could reach a project where the session may not act.
 */
export type RouteTarget = 'workspace' | 'workflow' | 'run' | 'approval' | 'runs';

export interface RoutePermission {
  readonly action: Action;
  readonly target: RouteTarget;
}

const on = (action: Action, target: RouteTarget = 'workspace'): RoutePermission => ({
  action,
  target,
});

/**
 * The action each platform route performs (REQ-212, REQ-213, D-283, D-291), keyed by
 * `<METHOD> <route template>`. A platform route missing here is refused to every key and every
 * session with 403, and a test keeps this table equal to the routes the api registers, so a
 * new route can't ship open by accident. The demo token is not checked: it keeps its v1 reach.
 */
export const ROUTE_PERMISSIONS: Readonly<Record<string, RoutePermission>> = {
  'GET /ops/flags': on('flags:read'),
  'GET /ops/health': on('health:read'),
  'POST /ops/client-errors': on('client_errors:report'),
  'POST /slack/links/preview': on('slack:link'),
  'POST /slack/links': on('slack:link'),
  'GET /slack/links': on('slack:link'),
  'DELETE /slack/links/:teamId/:slackUserId': on('slack:link'),
  'POST /teams/links/preview': on('teams:link'),
  'POST /teams/links': on('teams:link'),
  'GET /teams/links': on('teams:link'),
  'DELETE /teams/links/:tenantId/:aadObjectId': on('teams:link'),
  // Where the bot is installed, for an admin making a teams_bot endpoint (REQ-462).
  'GET /teams/conversations': on('webhooks:manage'),
  'GET /admin/features': on('features:read'),
  'GET /billing': on('billing:manage'),
  'POST /billing/checkout': on('billing:manage'),
  'POST /billing/portal': on('billing:manage'),
  'GET /billing/prices': on('billing:manage'),
  'POST /billing/preview': on('billing:manage'),
  'POST /billing/change': on('billing:manage'),
  'GET /organization': on('hierarchy:read'),
  'PATCH /organization': on('hierarchy:manage'),
  'GET /workspace': on('hierarchy:read'),
  'PATCH /workspace': on('hierarchy:manage'),
  'GET /projects': on('hierarchy:read'),
  'POST /projects': on('hierarchy:manage'),
  'PATCH /projects/:projectId': on('hierarchy:manage'),
  'DELETE /projects/:projectId': on('hierarchy:manage'),
  'GET /projects/:projectId/grants': on('members:manage'),
  'PUT /projects/:projectId/grants/:userId': on('members:manage'),
  'DELETE /projects/:projectId/grants/:userId': on('members:manage'),
  'PUT /workflows/:workflowId/project': on('hierarchy:manage'),
  'POST /workflows/compile': on('workflows:write'),
  // The add-ons on the caller's own key (REQ-653): editors, and no API key (ai:simulate is NO_KEY).
  'GET /addons': on('ai:simulate'),
  'POST /addons/compile': on('ai:simulate'),
  'POST /addons/chat': on('ai:simulate'),
  'POST /workflows/validate': on('workflows:read'),
  'POST /sandbox/simulate': on('workflows:read'),
  // Calls the real model and bills the workspace: editors in the builder only (REQ-338).
  'POST /sandbox/simulate/live': on('ai:simulate'),
  'GET /catalog': on('workflows:read'),
  'GET /catalog/workflows': on('workflows:read'),
  'GET /catalog/connections': on('workflows:read'),
  'GET /templates': on('workflows:read'),
  'GET /templates/:templateId': on('workflows:read'),
  'GET /templates/:templateId/thumbnail': on('workflows:read'),
  'POST /templates/:templateId/simulate': on('workflows:read'),
  'POST /templates/:templateId/instantiate': on('workflows:write'),
  'GET /examples': on('workflows:read'),
  'POST /examples': on('workflows:write'),
  // Removal deletes workflows, so it asks for what publish asks for.
  'DELETE /examples': on('workflows:publish'),
  // Up to 5 simulations a call, so it is held to the save's scope, not a reader's.
  'POST /workflows/:workflowId/template-preview': on('workflows:write', 'workflow'),
  'GET /workspace-templates': on('workflows:read'),
  'POST /workspace-templates': on('workflows:write'),
  'GET /workspace-templates/:templateId': on('workflows:read'),
  'DELETE /workspace-templates/:templateId': on('workflows:write'),
  'GET /workflows': on('workflows:read'),
  'GET /workflows/:workflowId': on('workflows:read', 'workflow'),
  'POST /workflows': on('workflows:write'),
  'PUT /workflows/:workflowId': on('workflows:write', 'workflow'),
  'POST /workflows/:workflowId/publish': on('workflows:publish', 'workflow'),
  'GET /workflows/:workflowId/builder': on('workflows:read', 'workflow'),
  'PUT /workflows/:workflowId/builder/ui': on('workflows:write', 'workflow'),
  // Presence (REQ-330): a viewer may be seen; only someone who may edit takes the lock.
  'PUT /workflows/:workflowId/builder/presence': on('workflows:read', 'workflow'),
  'DELETE /workflows/:workflowId/builder/presence': on('workflows:read', 'workflow'),
  'PUT /workflows/:workflowId/builder/lock': on('workflows:write', 'workflow'),
  'GET /workflows/:workflowId/samples': on('workflows:read', 'workflow'),
  'POST /workflows/:workflowId/samples': on('workflows:write', 'workflow'),
  // A sample's data can be a copied run input, so reading it takes what reading the run takes.
  'GET /workflows/:workflowId/samples/:sampleId': on('runs:read', 'workflow'),
  'PUT /workflows/:workflowId/samples/:sampleId': on('workflows:write', 'workflow'),
  'DELETE /workflows/:workflowId/samples/:sampleId': on('workflows:write', 'workflow'),
  'PUT /workflows/:workflowId/pins/:nodeId': on('workflows:write', 'workflow'),
  'DELETE /workflows/:workflowId/pins/:nodeId': on('workflows:write', 'workflow'),
  // Sample capture sessions (REQ-336): opening one is a sample write; its status is a read.
  'POST /workflows/:workflowId/sample-captures': on('workflows:write', 'workflow'),
  'GET /workflows/:workflowId/sample-captures/:captureId': on('workflows:read', 'workflow'),
  // Review comments (REQ-331): a reviewer who may only read can still comment and resolve.
  'GET /workflows/:workflowId/comments': on('workflows:read', 'workflow'),
  'POST /workflows/:workflowId/comments': on('workflows:read', 'workflow'),
  'POST /workflows/:workflowId/comments/:threadId/resolve': on('workflows:read', 'workflow'),
  'POST /workflows/:workflowId/comments/:threadId/reopen': on('workflows:read', 'workflow'),
  'GET /workflows/:workflowId/test-cases': on('workflows:read', 'workflow'),
  'PUT /workflows/:workflowId/test-cases/:name': on('workflows:write', 'workflow'),
  'DELETE /workflows/:workflowId/test-cases/:name': on('workflows:write', 'workflow'),
  // Simulates with fakes only, like /sandbox/simulate.
  'POST /workflows/:workflowId/test-cases/run': on('workflows:read', 'workflow'),
  'GET /workflows/:workflowId/builder/draft': on('workflows:read', 'workflow'),
  'PUT /workflows/:workflowId/builder/draft': on('workflows:write', 'workflow'),
  // Commit replaces the definition, so it takes the same action as PUT /workflows/{id}.
  'POST /workflows/:workflowId/builder/draft/commit': on('workflows:write', 'workflow'),
  'POST /workflows/:workflowId/builder/draft/compile': on('workflows:write', 'workflow'),
  'DELETE /workflows/:workflowId/builder/draft': on('workflows:write', 'workflow'),
  'GET /workflows/:workflowId/versions': on('workflows:read', 'workflow'),
  'GET /workflows/:workflowId/risk': on('workflows:read', 'workflow'),
  'GET /workflows/:workflowId/ai-health': on('workflows:read', 'workflow'),
  'GET /workflows/:workflowId/versions/:version': on('workflows:read', 'workflow'),
  'GET /workflows/:workflowId/diff': on('workflows:read', 'workflow'),
  'POST /workflows/:workflowId/versions/:version/rollback': on('workflows:publish', 'workflow'),
  'POST /workflows/:workflowId/versions/:version/export': on('workflows:read', 'workflow'),
  'GET /environment': on('workflows:read'),
  'POST /workflows/:workflowId/promotions/preview': on('workflows:publish', 'workflow'),
  'POST /workflows/:workflowId/promotions/publish': on('workflows:publish', 'workflow'),
  'GET /workflows/:workflowId/schedule': on('workflows:read', 'workflow'),
  // Pausing changes when runs start, so it takes the publish action, as rollback does.
  'POST /workflows/:workflowId/schedule/pause': on('workflows:publish', 'workflow'),
  'POST /workflows/:workflowId/schedule/resume': on('workflows:publish', 'workflow'),
  // A hold changes when runs start, like a schedule pause (REQ-385).
  'GET /workflows/:workflowId/intake-hold': on('workflows:read', 'workflow'),
  'PUT /workflows/:workflowId/intake-hold': on('workflows:publish', 'workflow'),
  'DELETE /workflows/:workflowId/intake-hold': on('workflows:publish', 'workflow'),
  'POST /workflows/:workflowId/trigger': on('runs:trigger', 'workflow'),
  'GET /runs': on('runs:read'),
  'GET /stats': on('runs:read'),
  'GET /stats/workflows': on('runs:read'),
  'GET /stats/failures': on('runs:read'),
  // AI spend (REQ-281): viewers see usage, as they see runs.
  'GET /stats/ai-spend': on('runs:read'),
  'GET /stats/ai-spend/breakdown': on('runs:read'),
  'GET /stats/ai-spend/forecast': on('runs:read'),
  // AI budgets (REQ-417): viewers see them beside the spend; owners and admins change them.
  'GET /ai/budgets': on('runs:read'),
  'PUT /ai/budgets': on('ai:manage'),
  'DELETE /ai/budgets': on('ai:manage'),
  // AI spend anomaly flags (REQ-598): read like spend, acknowledged by those who manage AI.
  'GET /ai/spend-anomalies': on('runs:read'),
  // Insights read the same spend as the usage page (REQ-599).
  'GET /ai/insights': on('runs:read'),
  'GET /ai/insights/digests': on('runs:read'),
  'POST /ai/spend-anomalies/:id/acknowledge': on('ai:manage'),
  // The change feed as SSE (REQ-235): the same reach as reading runs.
  'GET /events': on('runs:read'),
  'GET /runs/:runId': on('runs:read', 'run'),
  'GET /runs/:runId/steps/:stepSeq': on('runs:read', 'run'),
  'GET /runs/:runId/steps/:stepSeq/retries': on('runs:read', 'run'),
  'GET /runs/:runId/version': on('runs:read', 'run'),
  // Approval receipts (REQ-383): whoever reads the run reads who decided its gates.
  'GET /runs/:runId/approval-receipts': on('runs:read', 'run'),
  // Why a due run waits (REQ-382): whoever reads the run reads why it waits.
  'GET /runs/:runId/wait-reason': on('runs:read', 'run'),
  'POST /runs/:runId/cancel': on('runs:cancel', 'run'),
  // Acknowledging is an operator's call on a run, like cancel (REQ-372, D-1683).
  'POST /runs/:runId/acknowledge': on('runs:cancel', 'run'),
  // A re-run starts a run, so it takes the trigger action, on the run's workflow (REQ-230).
  'GET /runs/:runId/rerun/preview': on('runs:trigger', 'run'),
  'POST /runs/:runId/rerun': on('runs:trigger', 'run'),
  'GET /runs/:runId/recover': on('runs:trigger', 'run'),
  'POST /runs/:runId/recover': on('runs:trigger', 'run'),
  // Bulk actions (REQ-232) act on runs a filter picks, so a per-workflow grant doesn't reach
  // them and a session a project grant narrows can't use them (REQ-451, D-1183).
  'POST /bulk-actions/cancel': on('runs:cancel', 'runs'),
  'POST /bulk-actions/rerun': on('runs:trigger', 'runs'),
  'GET /bulk-actions/:bulkActionId': on('runs:read'),
  // Delivering an event moves a waiting run on, as a trigger starts one (REQ-284, D-1192). A
  // delivery by name can reach many workflows, so only the workspace action counts.
  'POST /wait-events': on('runs:trigger'),
  'POST /waitpoints/:waitpointId/complete': on('runs:trigger'),
  'POST /bulk-actions/:bulkActionId/stop': on('runs:cancel', 'runs'),
  'GET /workspace/setup': on('setup:read'),
  'PUT /workspace/setup': on('setup:manage'),
  'GET /workspace/members': on('members:manage'),
  'PATCH /workspace/members/:userId': on('members:manage'),
  'DELETE /workspace/members/:userId': on('members:manage'),
  'POST /workspace/invites': on('members:manage'),
  'GET /settings/runtime': on('settings:manage'),
  'GET /settings/limits': on('settings:manage'),
  'GET /settings/export': on('settings:manage'),
  'POST /settings/import': on('settings:manage'),
  'GET /settings/runtime/:key': on('settings:manage'),
  'PUT /settings/runtime/:key': on('settings:manage'),
  'GET /settings/runtime/:key/history': on('settings:manage'),
  'POST /settings/runtime/:key/rollback': on('settings:manage'),
  'POST /settings/runtime/rollback': on('settings:manage'),
  // Like renaming the org: a workspace admin session, then the org role is checked (REQ-450).
  'PUT /settings/org/:key': on('hierarchy:manage'),
  'GET /settings/retention': on('data:manage'),
  'PUT /settings/retention': on('data:manage'),
  // Who may join the install (REQ-729): single mode only, the settings admins'.
  'GET /settings/access': on('members:manage'),
  'PUT /settings/access': on('members:manage'),
  // Erasure (REQ-267 part two) is workspace-wide: no per-workflow grant reaches admin.
  'POST /runs/:runId/erase': on('data:manage'),
  'POST /data/erasure': on('data:manage'),
  'GET /approvals': on('approvals:read'),
  // The decisions log reads what the list already shows, so it takes the same scope (REQ-371).
  'GET /approvals/decisions': on('approvals:read'),
  'GET /approvals/decisions/export': on('approvals:read'),
  // Timing over gates the list already shows (REQ-489).
  'GET /approvals/sla': on('approvals:read'),
  'GET /approvals/stats': on('approvals:read'),
  'GET /approvals/:approvalId': on('approvals:read', 'approval'),
  // Session only; the service checks approvals:decide on the link's own workflow (REQ-464).
  'POST /approvals/email-links/preview': on('approvals:read'),
  'POST /approvals/email-links/confirm': on('approvals:read'),
  'POST /approvals/:approvalId/approve': on('approvals:decide', 'approval'),
  'POST /approvals/:approvalId/reject': on('approvals:decide', 'approval'),
  'GET /approvals/:approvalId/votes': on('approvals:read', 'approval'),
  // Who approves a gate is as strong as the gate itself, so it takes what publishing takes.
  'GET /workflows/:workflowId/approval-policies': on('workflows:read', 'workflow'),
  'PUT /workflows/:workflowId/approval-policies/:nodeId': on('workflows:publish', 'workflow'),
  // Lists members and their roles on the workflow, so the same right as setting the policy.
  'POST /workflows/:workflowId/approval-policies/:nodeId/preview': on(
    'workflows:publish',
    'workflow',
  ),
  // Draft review (REQ-591): an editor asks; a reviewer needs what publishing needs.
  'GET /workflows/:workflowId/reviews': on('workflows:read', 'workflow'),
  'POST /workflows/:workflowId/reviews': on('workflows:write', 'workflow'),
  'POST /workflows/:workflowId/reviews/:reviewId/approve': on('workflows:publish', 'workflow'),
  'POST /workflows/:workflowId/reviews/:reviewId/request-changes': on(
    'workflows:publish',
    'workflow',
  ),
  'POST /workflows/:workflowId/reviews/:reviewId/withdraw': on('workflows:write', 'workflow'),
  'GET /workflows/:workflowId/reviews/:reviewId/comments': on('workflows:read', 'workflow'),
  'POST /workflows/:workflowId/reviews/:reviewId/comments': on('workflows:write', 'workflow'),
  // A retry policy changes what a published step does to the outside world, like publishing.
  'GET /workflows/:workflowId/retry-policies': on('workflows:read', 'workflow'),
  'PUT /workflows/:workflowId/retry-policies/:nodeId': on('workflows:publish', 'workflow'),
  // Linking or detaching decides who may change what serves, like publishing (REQ-504).
  'GET /workflows/:workflowId/git-source': on('workflows:read', 'workflow'),
  'PUT /workflows/:workflowId/git-source': on('workflows:publish', 'workflow'),
  'DELETE /workflows/:workflowId/git-source': on('workflows:publish', 'workflow'),
  // A binding picks which credential a tenant's runs spend, so it is secrets management (REQ-384).
  'GET /workflows/:workflowId/secret-bindings': on('workflows:read', 'workflow'),
  'PUT /workflows/:workflowId/secret-bindings/:tenant': on('secrets:manage', 'workflow'),
  'POST /api-keys': on('keys:manage'),
  'GET /api-keys': on('keys:manage'),
  'GET /api-keys/:keyId': on('keys:manage'),
  'POST /api-keys/:keyId/revoke': on('keys:manage'),
  'PUT /secrets/:name': on('secrets:manage'),
  'GET /secrets': on('secrets:manage'),
  'GET /secrets/:name': on('secrets:manage'),
  'POST /secrets/:name/versions/:version/revoke': on('secrets:manage'),
  'PUT /connections/:name': on('secrets:manage'),
  'GET /connections': on('secrets:manage'),
  'GET /connections/:name': on('secrets:manage'),
  'POST /connections/:name/disable': on('secrets:manage'),
  'POST /connections/:name/enable': on('secrets:manage'),
  'POST /connections/:name/check': on('secrets:manage'),
  'GET /connections/:name/usage': on('secrets:manage'),
  'POST /connections/:name/consent': on('secrets:manage'),
  'GET /connections/oauth/callback': on('secrets:manage'),
  'POST /connections/:name/disconnect': on('secrets:manage'),
  // Importing is an admin's call; reading the operations is the builder's, like the catalog.
  'PUT /integrations/:name': on('settings:manage'),
  'GET /integrations': on('workflows:read'),
  'GET /integrations/:name': on('workflows:read'),
  'GET /integrations/:name/operations/:operation_id': on('workflows:read'),
  'GET /integrations/:name/diff': on('workflows:read'),
  'PUT /integrations/:name/mark': on('settings:manage'),
  'DELETE /integrations/:name/mark': on('settings:manage'),
  'GET /integrations/:name/mark/light.svg': on('workflows:read'),
  'GET /integrations/:name/mark/dark.svg': on('workflows:read'),
  // Outbound webhooks (REQ-237): endpoints hold a signing secret, so admins only, no key.
  'POST /webhooks': on('webhooks:manage'),
  'GET /webhooks': on('webhooks:manage'),
  'GET /webhooks/:webhookId': on('webhooks:manage'),
  'PATCH /webhooks/:webhookId': on('webhooks:manage'),
  'DELETE /webhooks/:webhookId': on('webhooks:manage'),
  'POST /webhooks/:webhookId/rotate-secret': on('webhooks:manage'),
  'GET /webhooks/:webhookId/deliveries': on('webhooks:manage'),
  'POST /webhooks/:webhookId/deliveries/:deliveryId/redeliver': on('webhooks:manage'),
  'POST /webhooks/:webhookId/test': on('webhooks:manage'),
  'GET /audit-events': on('audit:read'),
  'GET /audit-events/verify': on('audit:read'),
  'GET /audit-events/export': on('audit:read'),
  'GET /org/audit-events': on('audit:read'),
  'GET /org/audit-events/export': on('audit:read'),
  'GET /security/posture': on('audit:read'),
  'GET /security/acceptances': on('audit:read'),
  'POST /security/acceptances': on('settings:manage'),
  'POST /security/acceptances/:acceptanceId/revoke': on('settings:manage'),
  'GET /ai/requests': on('ai:read'),
  'GET /ai/connections': on('provider_connections:manage'),
  'GET /ai/connections/health': on('provider_connections:manage'),
  'GET /ai/connections/:connectionId/models': on('provider_connections:manage'),
  'POST /ai/connections': on('provider_connections:manage'),
  'POST /ai/connections/:connectionId/test': on('provider_connections:manage'),
  'PUT /ai/connections/:connectionId/enabled': on('provider_connections:manage'),
  'GET /ai/connections/:connectionId/keys': on('provider_connections:manage'),
  'POST /ai/connections/:connectionId/keys': on('provider_connections:manage'),
  'POST /ai/connections/:connectionId/keys/:keyId/revoke': on('provider_connections:manage'),
  // Editors pick routes in their nodes, so any member reads them; changing one is an admin's.
  'GET /ai/routes': on('ai:read'),
  'GET /ai/routes/:alias': on('ai:read'),
  'POST /ai/routes/:alias': on('provider_connections:manage'),
  'POST /ai/routes/:alias/retire': on('provider_connections:manage'),
  'POST /ai/routes/:alias/test': on('provider_connections:manage'),
  // Eval suites (REQ-283) sit beside the workflows they measure: anyone who reads workflows reads
  // them and editors save them, so a key can keep suites in CI next to its definitions.
  'GET /ai/eval-suites': on('workflows:read'),
  'GET /ai/eval-suites/:name': on('workflows:read'),
  'GET /ai/eval-suites/:name/versions': on('workflows:read'),
  'GET /ai/eval-suites/:name/versions/:version': on('workflows:read'),
  'POST /ai/eval-suites/:name': on('workflows:write'),
  'POST /ai/eval-suites/:name/runs': on('workflows:write'),
  'GET /ai/eval-suites/:name/schedule': on('workflows:read'),
  'PUT /ai/eval-suites/:name/schedule': on('workflows:write'),
  'DELETE /ai/eval-suites/:name/schedule': on('workflows:write'),
  'GET /ai/eval-runs': on('workflows:read'),
  // Knowledge bases (REQ-475) feed workflows' retrieve steps: readers of workflows read them,
  // editors fill and empty them.
  'GET /knowledge-bases': on('workflows:read'),
  'POST /knowledge-bases': on('workflows:write'),
  'GET /knowledge-bases/:name': on('workflows:read'),
  'DELETE /knowledge-bases/:name': on('workflows:write'),
  'GET /knowledge-bases/:name/documents': on('workflows:read'),
  'POST /knowledge-bases/:name/documents': on('workflows:write'),
  'DELETE /knowledge-bases/:name/documents/:id': on('workflows:write'),
  'GET /ai/eval-runs/:id': on('workflows:read'),
  'GET /ai/eval-runs/:id/compare': on('workflows:read'),
  'POST /ai/eval-runs/:id/cancel': on('workflows:write'),
  'GET /ai/run-key': on('ai:read'),
  'POST /ai/run-key': on('provider_connections:manage'),
  'GET /ai/default-route': on('ai:read'),
  'PUT /ai/default-route': on('provider_connections:manage'),
  'GET /ai/route-gates': on('ai:read'),
  'PUT /ai/route-gates': on('provider_connections:manage'),
  // Prompts (REQ-282): readers see them like routes; saving one changes nothing that serves until
  // a workflow naming it is published, so editors may.
  'GET /ai/prompts': on('ai:read'),
  'GET /ai/prompts/:name': on('ai:read'),
  'POST /ai/prompts/:name': on('workflows:write'),
  // Gateway keys for apps outside Relay (REQ-423): key metadata is credential data, admins only.
  'GET /ai/gateway-keys': on('ai:manage'),
  'POST /ai/gateway-keys': on('ai:manage'),
  'POST /ai/gateway-keys/:keyId/revoke': on('ai:manage'),
  'GET /ai/capture': on('ai:manage'),
  'PUT /ai/capture': on('ai:manage'),
  'GET /ai/requests/:requestId/content': on('ai:manage'),
};

/**
 * Platform routes only a multi-mode api registers (REQ-781), kept apart from the table above so
 * that table still equals the single-mode production route set. Support access needs an org
 * admin; the service also checks the org role, and no key may grant it.
 */
export const MULTI_MODE_ROUTE_PERMISSIONS: Readonly<Record<string, RoutePermission>> = {
  'GET /support-access': on('members:manage'),
  'POST /support-access': on('members:manage'),
  'POST /support-access/:grantId/revoke': on('members:manage'),
};

/** The scope an API key needs for each platform route, read off its action. */
export const ROUTE_SCOPES: Readonly<Record<string, RouteScope>> = Object.fromEntries(
  Object.entries(ROUTE_PERMISSIONS).map(([route, p]) => [route, KEY_SCOPE[p.action]]),
);

/** The API map is read-only metadata, like the flags: any key, any member (REQ-269, D-301). */
export const DOCS_PERMISSION: RoutePermission = on('flags:read');

/**
 * The route's permission: a platform route's from the table, or the docs one for /docs and its
 * files. HEAD is a GET without the body, so it needs the GET one.
 */
export function permissionFor(
  method: string,
  url: string | undefined,
  cache?: Cache<RoutePermission>,
): RoutePermission | null {
  if (url === undefined) return null;
  const verb = method === 'HEAD' ? 'GET' : method;
  // Swagger UI's own routes, checked only with RELAY_DOCS_AUTH (REQ-269). Kept out of the table,
  // which lists the platform routes.
  if (verb === 'GET' && (url === '/docs' || url.startsWith('/docs/'))) return DOCS_PERMISSION;
  const key = `${verb} ${url}`;
  const cached = cache?.get(key);
  if (cached !== undefined) return cached;
  const permission = ROUTE_PERMISSIONS[key] ?? MULTI_MODE_ROUTE_PERMISSIONS[key];
  // Only registered entries enter the cache, so arbitrary request paths cannot grow it.
  if (permission === undefined) return null;
  cache?.put(key, permission);
  return permission;
}

/** The scope for a request, or null for a route that is neither a platform route nor /docs. */
export function scopeFor(method: string, url: string | undefined): RouteScope | null {
  const p = permissionFor(method, url);
  return p === null ? null : KEY_SCOPE[p.action];
}
