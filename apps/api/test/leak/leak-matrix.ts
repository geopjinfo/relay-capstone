import type { TenantSeed } from '../../../../test/harness/two-tenant.js';

// The cross-tenant leak matrix (REQ-760): one entry per operation in openapi.production.json, so a
// new route can't ship without saying how tenant isolation is checked for it.

export type LeakCase =
  /** A path naming tenant B's resource: answered 404 (D-V3-8) with nothing of B in the body. */
  | ({ readonly kind: 'probe' } & ProbeOptions)
  /** A read with no tenant id in the path: may succeed, but lists none of B's rows. */
  | { readonly kind: 'list' }
  /** A write with no tenant id in the path: whatever it answers, B's rows don't change. */
  | { readonly kind: 'write' }
  /**
   * A create-or-replace keyed by a name unique per workspace: A may make its own row under B's
   * name, and B's row must not change. These run last, since A then holds a row of that name.
   */
  | ({ readonly kind: 'upsert' } & Omit<ProbeOptions, 'status'>)
  /** Names something the two-tenant fixture doesn't seed yet; becomes a probe when it does. */
  | { readonly kind: 'unseeded'; readonly params: readonly string[] }
  /** Not reached with a tenant token at all; the reason says what guards it instead. */
  | { readonly kind: 'exempt'; readonly reason: string };

export interface ProbeOptions {
  /** Answers other than 404 need a reason. */
  readonly status: readonly number[];
  readonly reason?: string;
  /** Merged into the body sampled from the schema; `{param}` in a string takes tenant B's value. */
  readonly body?: Readonly<Record<string, unknown>>;
  readonly query?: Readonly<Record<string, string>>;
}

const probe = (o: Partial<ProbeOptions> = {}): LeakCase => ({
  kind: 'probe',
  ...o,
  status: o.status ?? [404],
});

// The demo token isn't a signed-in member or an admin, so these routes refuse it before any
// lookup. Tenant routing (T1) adds a signed-in tenant A and turns them into 404 probes.
const SESSION_ONLY =
  'Refused to the demo token before the lookup (needs a signed-in member or an admin); re-probed for 404 with a session in T1.';
const sessionOnly = (): LeakCase => probe({ status: [403], reason: SESSION_ONLY });
// A promotion bundle is checked whole (hash, source environment) before the workflow is looked
// up, and a valid one can only be built from B's own definition.
const BUNDLE =
  "Refuses a bundle that fails its own checks before any lookup; a passing bundle needs B's definition.";
const GATEWAY =
  'Answered from the AI gateway (Prism-lite), which this suite does not run; the gateway keeps its own per-tenant keys and suite.';
const upsert = (o: Omit<ProbeOptions, 'status'> = {}): LeakCase => ({ kind: 'upsert', ...o });
const list = (): LeakCase => ({ kind: 'list' });
const write = (): LeakCase => ({ kind: 'write' });
const unseeded = (...params: string[]): LeakCase => ({ kind: 'unseeded', params });
const exempt = (reason: string): LeakCase => ({ kind: 'exempt', reason });

/**
 * Tenant B's value for a path parameter, or undefined when the fixture seeds no such thing.
 * `name` and `keyId` mean different things under different routes, so the path decides.
 */
export function paramValue(path: string, param: string, b: TenantSeed): string | undefined {
  switch (param) {
    case 'workflowId':
      return b.workflowId;
    case 'runId':
      return b.runId;
    case 'approvalId':
      return b.approvalId;
    // The fixture's run is parked on step 1, node `gate`, of workflow version 1.
    case 'stepSeq':
      return '1';
    case 'nodeId':
      return 'gate';
    case 'version':
      return path.startsWith('/workflows/') ? '1' : undefined;
    case 'name':
      if (path.startsWith('/secrets/')) return b.secretName;
      if (path.startsWith('/connections/')) return b.connectionName;
      return undefined;
    case 'keyId':
      return path.startsWith('/api-keys/') ? b.apiKeyId : undefined;
    case 'userId':
      return path.startsWith('/workspace/members/') ? b.userId : undefined;
    default:
      return undefined;
  }
}

export const LEAK_MATRIX: Readonly<Record<string, LeakCase>> = {
  'GET /health': exempt('Probe endpoints with no tenant data.'),
  'GET /ready': exempt('Probe endpoints with no tenant data.'),
  'POST /hooks/{workflowId}': exempt(
    "Inbound trigger authenticated by the workflow's own secret, not a tenant token (REQ-713).",
  ),
  'POST /hooks/{workflowId}/email/postmark': exempt(
    "Inbound trigger authenticated by the workflow's own secret, not a tenant token (REQ-713).",
  ),
  'POST /workspace/invites/accept': exempt('Acts on an invite token the caller holds (REQ-435).'),
  'POST /demo/visitors': exempt(
    'Hosted-trial visitor routes, authenticated by a visitor token, not a tenant token (REQ-486).',
  ),
  'POST /capture/{token}': exempt('Inbound capture authenticated by its one-time token (REQ-336).'),
  'POST /auth/login': exempt(
    'Sign-in and session routes act on the caller, not on a tenant resource.',
  ),
  'GET /auth/methods': exempt(
    'Sign-in and session routes act on the caller, not on a tenant resource.',
  ),
  'GET /auth/session': exempt(
    'Sign-in and session routes act on the caller, not on a tenant resource.',
  ),
  'POST /auth/logout': exempt(
    'Sign-in and session routes act on the caller, not on a tenant resource.',
  ),
  'POST /integrations/slack/interactions': exempt(
    'Inbound vendor callback authenticated by the vendor signature, not a tenant token.',
  ),
  'POST /integrations/teams/messages': exempt(
    'Inbound vendor callback authenticated by the vendor signature, not a tenant token.',
  ),
  'GET /demo/workflows': exempt(
    'Hosted-trial visitor routes, authenticated by a visitor token, not a tenant token (REQ-486).',
  ),
  'POST /demo/runs': exempt(
    'Hosted-trial visitor routes, authenticated by a visitor token, not a tenant token (REQ-486).',
  ),
  'GET /demo/runs': exempt(
    'Hosted-trial visitor routes, authenticated by a visitor token, not a tenant token (REQ-486).',
  ),
  'GET /demo/runs/{runId}': exempt(
    'Hosted-trial visitor routes, authenticated by a visitor token, not a tenant token (REQ-486).',
  ),
  'POST /demo/runs/{runId}/approve': exempt(
    'Hosted-trial visitor routes, authenticated by a visitor token, not a tenant token (REQ-486).',
  ),
  'POST /demo/runs/{runId}/reject': exempt(
    'Hosted-trial visitor routes, authenticated by a visitor token, not a tenant token (REQ-486).',
  ),
  'GET /demo/runs/{runId}/recover': exempt(
    'Hosted-trial visitor routes, authenticated by a visitor token, not a tenant token (REQ-486).',
  ),
  'POST /demo/runs/{runId}/recover': exempt(
    'Hosted-trial visitor routes, authenticated by a visitor token, not a tenant token (REQ-486).',
  ),
  'GET /ops/flags': list(),
  'GET /workspace/setup': list(),
  'PUT /workspace/setup': write(),
  'GET /workspace/members': list(),
  'PATCH /workspace/members/{userId}': sessionOnly(),
  'DELETE /workspace/members/{userId}': sessionOnly(),
  'POST /workspace/invites': write(),
  'GET /admin/features': list(),
  'GET /settings/runtime': list(),
  'GET /settings/limits': list(),
  'GET /settings/runtime/{key}': unseeded('key'),
  'PUT /settings/runtime/{key}': unseeded('key'),
  'GET /settings/runtime/{key}/history': unseeded('key'),
  'POST /settings/runtime/{key}/rollback': unseeded('key'),
  'POST /settings/runtime/rollback': write(),
  'GET /settings/export': list(),
  'POST /settings/import': write(),
  'PUT /settings/org/{key}': unseeded('key'),
  'POST /ops/client-errors': exempt('Write-only error beacon with no tenant data.'),
  'GET /ops/health': list(),
  'POST /workflows/compile': write(),
  'POST /workflows/validate': write(),
  'GET /catalog': list(),
  'GET /workflows/{workflowId}/builder': probe(),
  'PUT /workflows/{workflowId}/builder/ui': probe(),
  'GET /workflows/{workflowId}/builder/draft': probe(),
  'PUT /workflows/{workflowId}/builder/draft': probe(),
  'DELETE /workflows/{workflowId}/builder/draft': probe(),
  'POST /workflows/{workflowId}/builder/draft/commit': probe(),
  'POST /workflows/{workflowId}/builder/draft/compile': probe(),
  'GET /workflows/{workflowId}/samples': probe(),
  'POST /workflows/{workflowId}/samples': probe(),
  'GET /workflows/{workflowId}/samples/{sampleId}': unseeded('sampleId'),
  'PUT /workflows/{workflowId}/samples/{sampleId}': unseeded('sampleId'),
  'DELETE /workflows/{workflowId}/samples/{sampleId}': unseeded('sampleId'),
  'PUT /workflows/{workflowId}/pins/{nodeId}': probe(),
  'DELETE /workflows/{workflowId}/pins/{nodeId}': probe(),
  'POST /workflows/{workflowId}/sample-captures': probe(),
  'GET /workflows/{workflowId}/sample-captures/{captureId}': unseeded('captureId'),
  'PUT /workflows/{workflowId}/builder/presence': probe(),
  'DELETE /workflows/{workflowId}/builder/presence': probe(),
  'PUT /workflows/{workflowId}/builder/lock': probe(),
  'GET /workflows/{workflowId}/test-cases': probe(),
  'PUT /workflows/{workflowId}/test-cases/{name}': unseeded('name'),
  'DELETE /workflows/{workflowId}/test-cases/{name}': unseeded('name'),
  'POST /workflows/{workflowId}/test-cases/run': probe(),
  'GET /catalog/workflows': list(),
  'GET /workflows/{workflowId}/comments': probe(),
  'POST /workflows/{workflowId}/comments': probe(),
  'POST /workflows/{workflowId}/comments/{threadId}/resolve': unseeded('threadId'),
  'POST /workflows/{workflowId}/comments/{threadId}/reopen': unseeded('threadId'),
  'GET /workflows/{workflowId}/versions': probe(),
  'GET /workflows/{workflowId}/versions/{version}': probe(),
  'GET /workflows/{workflowId}/diff': probe({ query: { from: '1', to: 'draft' } }),
  'POST /workflows/{workflowId}/versions/{version}/rollback': probe(),
  'GET /stats/workflows': list(),
  'GET /stats/failures': list(),
  'GET /stats/ai-spend': list(),
  'GET /stats/ai-spend/breakdown': list(),
  'GET /stats/ai-spend/forecast': list(),
  'GET /ai/budgets': list(),
  'PUT /ai/budgets': write(),
  'DELETE /ai/budgets': write(),
  'GET /knowledge-bases': list(),
  'POST /knowledge-bases': write(),
  'GET /knowledge-bases/{name}': unseeded('name'),
  'DELETE /knowledge-bases/{name}': unseeded('name'),
  'GET /knowledge-bases/{name}/documents': unseeded('name'),
  'POST /knowledge-bases/{name}/documents': unseeded('name'),
  'DELETE /knowledge-bases/{name}/documents/{id}': unseeded('name', 'id'),
  'GET /ai/eval-suites': list(),
  'GET /ai/eval-suites/{name}': unseeded('name'),
  'POST /ai/eval-suites/{name}': unseeded('name'),
  'GET /ai/eval-suites/{name}/versions': unseeded('name'),
  'GET /ai/eval-suites/{name}/versions/{version}': unseeded('name', 'version'),
  'POST /ai/eval-suites/{name}/runs': unseeded('name'),
  'GET /ai/eval-suites/{name}/schedule': unseeded('name'),
  'PUT /ai/eval-suites/{name}/schedule': unseeded('name'),
  'DELETE /ai/eval-suites/{name}/schedule': unseeded('name'),
  'GET /ai/eval-runs': list(),
  'GET /ai/eval-runs/{id}': unseeded('id'),
  'GET /ai/eval-runs/{id}/compare': unseeded('id'),
  'POST /ai/eval-runs/{id}/cancel': unseeded('id'),
  'GET /ai/insights': list(),
  'GET /ai/insights/digests': list(),
  'GET /ai/spend-anomalies': list(),
  'POST /ai/spend-anomalies/{id}/acknowledge': unseeded('id'),
  'GET /runs/{runId}/rerun/preview': probe(),
  'POST /runs/{runId}/rerun': probe(),
  'POST /bulk-actions/cancel': write(),
  'POST /bulk-actions/rerun': write(),
  'GET /bulk-actions/{bulkActionId}': unseeded('bulkActionId'),
  'POST /bulk-actions/{bulkActionId}/stop': unseeded('bulkActionId'),
  'GET /audit-events': list(),
  'GET /audit-events/verify': list(),
  'GET /audit-events/export': list(),
  'GET /approvals/decisions': list(),
  'GET /approvals/decisions/export': list(),
  'GET /approvals/sla': list(),
  'GET /approvals/stats': list(),
  'GET /workflows/{workflowId}/risk': probe(),
  'GET /workflows/{workflowId}/ai-health': probe(),
  'GET /security/posture': list(),
  'GET /security/acceptances': list(),
  'POST /security/acceptances': write(),
  'POST /security/acceptances/{acceptanceId}/revoke': unseeded('acceptanceId'),
  'GET /workflows/{workflowId}/schedule': probe(),
  'POST /workflows/{workflowId}/schedule/pause': probe(),
  'POST /workflows/{workflowId}/schedule/resume': probe(),
  'GET /workflows/{workflowId}/intake-hold': probe(),
  'PUT /workflows/{workflowId}/intake-hold': probe(),
  'DELETE /workflows/{workflowId}/intake-hold': probe(),
  'GET /settings/retention': list(),
  'PUT /settings/retention': write(),
  'POST /runs/{runId}/erase': probe(),
  'POST /data/erasure': write(),
  'POST /sandbox/simulate': write(),
  'POST /sandbox/simulate/live': write(),
  'GET /templates': list(),
  'GET /templates/{templateId}': unseeded('templateId'),
  'GET /templates/{templateId}/thumbnail': unseeded('templateId'),
  'POST /templates/{templateId}/simulate': unseeded('templateId'),
  'POST /templates/{templateId}/instantiate': unseeded('templateId'),
  'GET /examples': list(),
  'POST /examples': write(),
  'DELETE /examples': write(),
  'POST /workflows/{workflowId}/template-preview': probe(),
  'GET /workspace-templates': list(),
  'POST /workspace-templates': write(),
  'GET /workspace-templates/{templateId}': unseeded('templateId'),
  'DELETE /workspace-templates/{templateId}': unseeded('templateId'),
  'GET /organization': list(),
  'PATCH /organization': write(),
  'GET /workspace': list(),
  'PATCH /workspace': write(),
  'GET /projects': list(),
  'POST /projects': write(),
  'PATCH /projects/{projectId}': unseeded('projectId'),
  'DELETE /projects/{projectId}': unseeded('projectId'),
  'GET /projects/{projectId}/grants': unseeded('projectId'),
  'PUT /projects/{projectId}/grants/{userId}': unseeded('projectId', 'userId'),
  'DELETE /projects/{projectId}/grants/{userId}': unseeded('projectId', 'userId'),
  'PUT /workflows/{workflowId}/project': sessionOnly(),
  'GET /workflows': list(),
  'POST /workflows': write(),
  'GET /workflows/{workflowId}': probe(),
  'PUT /workflows/{workflowId}': probe({ body: { id: '{workflowId}' } }),
  'POST /workflows/{workflowId}/publish': probe(),
  'POST /workflows/{workflowId}/trigger': probe(),
  'GET /workflows/{workflowId}/approval-policies': probe(),
  'PUT /workflows/{workflowId}/approval-policies/{nodeId}': probe(),
  'GET /approvals/{approvalId}/votes': probe(),
  'POST /workflows/{workflowId}/approval-policies/{nodeId}/preview': probe(),
  'GET /workflows/{workflowId}/retry-policies': probe(),
  'PUT /workflows/{workflowId}/retry-policies/{nodeId}': probe(),
  'GET /ai/prompts': list(),
  'GET /ai/prompts/{name}': unseeded('name'),
  'POST /ai/prompts/{name}': unseeded('name'),
  'GET /workflows/{workflowId}/git-source': probe(),
  'PUT /workflows/{workflowId}/git-source': probe(),
  'DELETE /workflows/{workflowId}/git-source': probe(),
  'GET /workflows/{workflowId}/secret-bindings': probe(),
  'PUT /workflows/{workflowId}/secret-bindings/{tenant}': unseeded('tenant'),
  'GET /workflows/{workflowId}/reviews': probe(),
  'POST /workflows/{workflowId}/reviews': sessionOnly(),
  'POST /workflows/{workflowId}/reviews/{reviewId}/approve': unseeded('reviewId'),
  'POST /workflows/{workflowId}/reviews/{reviewId}/request-changes': unseeded('reviewId'),
  'POST /workflows/{workflowId}/reviews/{reviewId}/withdraw': unseeded('reviewId'),
  'GET /workflows/{workflowId}/reviews/{reviewId}/comments': unseeded('reviewId'),
  'POST /workflows/{workflowId}/reviews/{reviewId}/comments': unseeded('reviewId'),
  'GET /environment': list(),
  'POST /workflows/{workflowId}/versions/{version}/export': probe(),
  'POST /workflows/{workflowId}/promotions/preview': probe({ status: [400], reason: BUNDLE }),
  'POST /workflows/{workflowId}/promotions/publish': probe({ status: [400], reason: BUNDLE }),
  'GET /approvals': list(),
  'GET /approvals/{approvalId}': probe(),
  'POST /approvals/{approvalId}/approve': probe(),
  'POST /approvals/{approvalId}/reject': probe(),
  'GET /runs/{runId}/approval-receipts': probe(),
  'POST /runs/{runId}/cancel': probe(),
  'GET /runs': list(),
  'GET /runs/{runId}': probe(),
  'GET /runs/{runId}/version': probe(),
  'GET /runs/{runId}/steps/{stepSeq}': probe(),
  'POST /runs/{runId}/acknowledge': probe(),
  'GET /runs/{runId}/wait-reason': probe(),
  'GET /runs/{runId}/recover': probe(),
  'POST /runs/{runId}/recover': probe(),
  'GET /runs/{runId}/steps/{stepSeq}/retries': probe(),
  'POST /wait-events': write(),
  'POST /waitpoints/{waitpointId}/complete': unseeded('waitpointId'),
  'GET /stats': list(),
  'POST /api-keys': write(),
  'GET /api-keys': list(),
  'GET /api-keys/{keyId}': probe(),
  'POST /api-keys/{keyId}/revoke': probe(),
  'PUT /secrets/{name}': upsert(),
  'GET /secrets/{name}': probe(),
  'GET /secrets': list(),
  'POST /secrets/{name}/versions/{version}/revoke': unseeded('version'),
  'POST /connections/{name}/consent': sessionOnly(),
  'GET /connections/oauth/callback': exempt(
    'OAuth redirect target authenticated by its state parameter (REQ-466).',
  ),
  'POST /connections/{name}/disconnect': probe(),
  'PUT /connections/{name}': upsert({ body: { allowed_origins: ['https://example.com'] } }),
  'GET /connections/{name}': probe(),
  'GET /catalog/connections': list(),
  'GET /connections': list(),
  'GET /connections/{name}/usage': probe(),
  'POST /connections/{name}/check': probe(),
  'POST /connections/{name}/disable': probe(),
  'POST /connections/{name}/enable': probe(),
  'POST /slack/links/preview': write(),
  'POST /slack/links': write(),
  'GET /slack/links': list(),
  'DELETE /slack/links/{teamId}/{slackUserId}': unseeded('teamId', 'slackUserId'),
  'POST /approvals/email-links/preview': write(),
  'POST /approvals/email-links/confirm': write(),
  'POST /teams/links/preview': write(),
  'POST /teams/links': write(),
  'GET /teams/links': list(),
  'DELETE /teams/links/{tenantId}/{aadObjectId}': unseeded('tenantId', 'aadObjectId'),
  'GET /teams/conversations': list(),
  'PUT /integrations/{name}': unseeded('name'),
  'GET /integrations/{name}': unseeded('name'),
  'GET /integrations': list(),
  'GET /integrations/{name}/operations/{operation_id}': unseeded('name', 'operation_id'),
  'GET /integrations/{name}/diff': unseeded('name'),
  'PUT /integrations/{name}/mark': unseeded('name'),
  'DELETE /integrations/{name}/mark': unseeded('name'),
  'GET /integrations/{name}/mark/light.svg': unseeded('name'),
  'GET /integrations/{name}/mark/dark.svg': unseeded('name'),
  'GET /ai/connections': list(),
  'POST /ai/connections': write(),
  'GET /ai/connections/health': list(),
  'GET /ai/connections/{connectionId}/models': unseeded('connectionId'),
  'POST /ai/connections/{connectionId}/test': unseeded('connectionId'),
  'PUT /ai/connections/{connectionId}/enabled': unseeded('connectionId'),
  'GET /ai/connections/{connectionId}/keys': unseeded('connectionId'),
  'POST /ai/connections/{connectionId}/keys': unseeded('connectionId'),
  'POST /ai/connections/{connectionId}/keys/{keyId}/revoke': unseeded('connectionId', 'keyId'),
  'GET /ai/gateway-keys': list(),
  'POST /ai/gateway-keys': exempt(GATEWAY),
  'POST /ai/gateway-keys/{keyId}/revoke': unseeded('keyId'),
  'GET /ai/run-key': list(),
  'POST /ai/run-key': write(),
  'GET /ai/routes': list(),
  'GET /ai/routes/{alias}': unseeded('alias'),
  'POST /ai/routes/{alias}': unseeded('alias'),
  'POST /ai/routes/{alias}/retire': unseeded('alias'),
  'POST /ai/routes/{alias}/test': unseeded('alias'),
  'GET /ai/route-gates': list(),
  'PUT /ai/route-gates': write(),
  'GET /ai/default-route': list(),
  'PUT /ai/default-route': write(),
  'GET /ai/requests': exempt(GATEWAY),
  'GET /ai/capture': exempt(GATEWAY),
  'PUT /ai/capture': write(),
  'GET /ai/requests/{requestId}/content': unseeded('requestId'),
  'POST /webhooks': write(),
  'GET /webhooks': list(),
  'GET /webhooks/{webhookId}': unseeded('webhookId'),
  'PATCH /webhooks/{webhookId}': unseeded('webhookId'),
  'DELETE /webhooks/{webhookId}': unseeded('webhookId'),
  'POST /webhooks/{webhookId}/rotate-secret': unseeded('webhookId'),
  'GET /webhooks/{webhookId}/deliveries': unseeded('webhookId'),
  'POST /webhooks/{webhookId}/deliveries/{deliveryId}/redeliver': unseeded(
    'webhookId',
    'deliveryId',
  ),
  'POST /webhooks/{webhookId}/test': unseeded('webhookId'),
  'GET /events': exempt('A long-lived stream; the side-channel suite (REQ-762) covers it.'),
};
