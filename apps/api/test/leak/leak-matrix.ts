import { ORG_SETTING_KEY, SETTING_KEY, type LeakTenant } from './seed-extras.js';

// The cross-tenant leak matrix (REQ-760): one entry per operation in openapi.production.json, so a
// new route can't ship without saying how tenant isolation is checked for it.

export interface CallOptions {
  /**
   * The answers allowed: by default 404 for a probe and any 2xx otherwise. Anything else needs a
   * reason, and a probe may never answer 2xx.
   */
  readonly status?: readonly number[];
  readonly reason?: string;
  /** Merged into the body sampled from the schema; `{param}` in a string takes tenant B's value. */
  readonly body?: Readonly<Record<string, unknown>>;
  readonly query?: Readonly<Record<string, string>>;
}

export type LeakCase =
  /** A path naming tenant B's resource: answered 404 `not_found` (D-V3-8), nothing of B shown. */
  | ({ readonly kind: 'probe' } & CallOptions)
  /** A read with no tenant id in the path: lists none of B's rows. */
  | ({ readonly kind: 'list' } & CallOptions)
  /** A write with no tenant id in the path: whatever it does, B's rows don't change. */
  | ({ readonly kind: 'write' } & CallOptions)
  /**
   * A create-or-replace keyed by a name unique per workspace: A may make its own row under B's
   * name, and B's row must not change. These run last, since A then holds a row of that name.
   */
  | ({ readonly kind: 'upsert' } & CallOptions)
  /** Names something no seed covers yet; becomes a probe once one does. */
  | { readonly kind: 'unseeded'; readonly params: readonly string[] }
  /** Not reached with a tenant token at all; the reason says what guards it instead. */
  | { readonly kind: 'exempt'; readonly reason: string };

const probe = (o: CallOptions = {}): LeakCase => ({ kind: 'probe', ...o });
const list = (o: CallOptions = {}): LeakCase => ({ kind: 'list', ...o });
const write = (o: CallOptions = {}): LeakCase => ({ kind: 'write', ...o });
const upsert = (o: CallOptions = {}): LeakCase => ({ kind: 'upsert', ...o });
const exempt = (reason: string): LeakCase => ({ kind: 'exempt', reason });

// A bundle's hash is checked before the workflow is looked up. A bundle A hashes itself under
// B's id gets past it and is answered as a new workflow, which the global id collision makes a
// T1 question (REQ-705 gives multi-mode workflows generated ids).
const promotion = {
  status: [422],
  reason:
    "The bundle hash is checked before any lookup; a self-hashed bundle under B's id is covered with REQ-705 in T1.",
  body: { bundle: { definition: { id: '{workflowId}' }, source: { workflow_id: '{workflowId}' } } },
};
const OWN_SETTINGS =
  "Checked against A's own settings before any write, and the sampled versions don't match them.";
const LINK_TOKEN =
  'Acts on the one-time link token in the body, which names the tenant; a made-up one is refused.';
const CATALOG =
  "The template catalog is checked in and the same for every workspace; instantiating one acts in the caller's own.";
const GATEWAY =
  'Answered from the AI gateway (Prism-lite), which this suite does not run; the gateway keeps its own per-tenant keys and suite.';
const SINGLE_ONLY_ACCESS =
  "The install's who-may-join policy is single mode's; a multi-mode api has none to show or set.";
const OPERATOR_ONLY =
  "Only a listed platform operator's session reaches the operator routes; A's owner session hears the not-found answer (REQ-780).";

/**
 * Tenant B's value for a path parameter, or undefined when nothing of B's is seeded for it.
 * `name`, `id` and others mean different things under different routes, so the path decides.
 */
export function paramValue(path: string, param: string, b: LeakTenant): string | undefined {
  const under = (prefix: string): boolean => path.startsWith(prefix);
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
      return under('/workflows/') || under('/ai/eval-suites/') || under('/secrets/')
        ? '1'
        : undefined;
    case 'name':
      if (under('/secrets/')) return b.secretName;
      if (under('/connections/')) return b.connectionName;
      if (under('/workflows/')) return b.testCase;
      if (under('/knowledge-bases/')) return b.knowledgeBase;
      if (under('/ai/eval-suites/')) return b.evalSuite;
      if (under('/ai/prompts/')) return b.prompt;
      if (under('/integrations/')) return b.integration;
      return undefined;
    case 'id':
      if (under('/knowledge-bases/')) return b.kbDocumentId;
      if (under('/ai/eval-runs/')) return b.evalRunId;
      if (under('/ai/spend-anomalies/')) return b.spendAnomalyId;
      return undefined;
    case 'key':
      if (under('/settings/runtime/')) return SETTING_KEY;
      if (under('/settings/org/')) return ORG_SETTING_KEY;
      return undefined;
    case 'keyId':
      return under('/api-keys/') ? b.apiKeyId : undefined;
    case 'userId':
      return under('/workspace/members/') || under('/projects/') || under('/orgs/')
        ? b.userId
        : undefined;
    case 'templateId':
      // The /templates catalog is checked in and shared by every workspace.
      return under('/workspace-templates/') ? b.workspaceTemplateId : undefined;
    case 'sampleId':
      return b.sampleId;
    case 'captureId':
      return b.captureId;
    case 'threadId':
      return b.commentThreadId;
    case 'bulkActionId':
      return b.bulkActionId;
    case 'acceptanceId':
      return b.acceptanceId;
    case 'projectId':
      return b.projectId;
    case 'tenant':
      return b.bindingTenant;
    case 'reviewId':
      return b.reviewId;
    case 'waitpointId':
      return b.waitpointId;
    case 'teamId':
      return b.slackTeamId;
    case 'slackUserId':
      return b.slackUserId;
    case 'tenantId':
      return b.teamsTenantId;
    case 'aadObjectId':
      return b.aadObjectId;
    case 'operation_id':
      return b.operationId;
    case 'webhookId':
      return b.webhookId;
    case 'deliveryId':
      return b.deliveryId;
    case 'slug':
      return under('/orgs/') ? b.orgSlug : undefined;
    case 'workspaceSlug':
      return b.workspaceSlug;
    case 'domain':
      return under('/orgs/') ? b.ssoDomain : undefined;
    case 'inviteId':
      return under('/orgs/') ? b.inviteId : undefined;
    case 'orgId':
      return under('/operator/') ? b.orgId : undefined;
    case 'workspaceId':
      return under('/operator/') ? b.workspaceId : undefined;
    case 'grantId':
      return under('/support-access/') ? b.supportGrantId : undefined;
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
  'GET /invites/{token}': exempt(
    'Reads the invite its own link names; the token is the secret (REQ-732).',
  ),
  'POST /invites/{token}/accept': exempt(
    'Joins the org its own link names, as the signed-in invited address (REQ-732).',
  ),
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
  'GET /auth/sso/start': exempt(
    'Sign-in redirect before any session; it names an org only by the email domain it verified (REQ-736).',
  ),
  'GET /auth/sso/callback': exempt(
    'Sign-in callback before any session, bound to its flow cookie (REQ-736).',
  ),
  'POST /auth/sso/saml/acs': exempt(
    "An org SAML IdP's sign-in post before any session, bound to its flow cookie (REQ-737).",
  ),
  'GET /auth/session': exempt(
    'Sign-in and session routes act on the caller, not on a tenant resource.',
  ),
  'POST /auth/logout': exempt(
    'Sign-in and session routes act on the caller, not on a tenant resource.',
  ),
  'DELETE /account/identities/{provider}': exempt(
    'Account routes act on the signed-in person, not on a tenant.',
  ),
  'GET /auth/{provider}/start': exempt('Sign-in starts before any tenant is known.'),
  'GET /auth/{provider}/callback': exempt('Sign-in finishes before any tenant is known.'),
  'GET /account': exempt('Account routes act on the signed-in person, not on a tenant.'),
  'DELETE /account': exempt('Account routes act on the signed-in person, not on a tenant.'),
  'GET /auth/options': exempt(
    "Sign-in options are the install's, shown before any tenant is known.",
  ),
  'POST /auth/reset': exempt('A reset is asked for before anyone is signed in.'),
  'POST /signup': exempt('Sign-up happens before anyone is signed in or any tenant is known.'),
  'POST /auth/reset/confirm': exempt('A reset link is spent before anyone is signed in.'),
  'POST /signup/verify': exempt('A verify link is spent before anyone is signed in.'),
  'POST /signup/resend': exempt('A verify link is asked for before anyone is signed in.'),
  'PATCH /account': exempt('Account routes act on the signed-in person, not on a tenant.'),
  'POST /account/password': exempt('Account routes act on the signed-in person, not on a tenant.'),
  'POST /account/totp': exempt('Account routes act on the signed-in person, not on a tenant.'),
  'POST /account/totp/confirm': exempt(
    'Account routes act on the signed-in person, not on a tenant.',
  ),
  'DELETE /account/totp': exempt('Account routes act on the signed-in person, not on a tenant.'),
  'POST /account/export': exempt('Account routes act on the signed-in person, not on a tenant.'),
  'GET /account/exports': exempt('Account routes act on the signed-in person, not on a tenant.'),
  'GET /account/exports/{id}': exempt(
    'Account routes act on the signed-in person, not on a tenant.',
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
  'GET /demo/addons': exempt(
    'Hosted-trial visitor routes, authenticated by a visitor token, not a tenant token (REQ-486).',
  ),
  'POST /demo/addons/compile': exempt(
    'Hosted-trial visitor routes, authenticated by a visitor token, not a tenant token (REQ-486).',
  ),
  'POST /demo/addons/chat': exempt(
    'Hosted-trial visitor routes, authenticated by a visitor token, not a tenant token (REQ-486).',
  ),
  'GET /addons': exempt(
    "Add-ons on the caller's own model key (REQ-653): answered through the BYOK gateway, which this suite does not run, and they read or write no tenant rows.",
  ),
  'POST /addons/compile': exempt(
    "Add-ons on the caller's own model key (REQ-653): answered through the BYOK gateway, which this suite does not run, and they read or write no tenant rows.",
  ),
  'POST /addons/chat': exempt(
    "Add-ons on the caller's own model key (REQ-653): answered through the BYOK gateway, which this suite does not run, and they read or write no tenant rows.",
  ),
  'POST /billing/stripe/webhook': exempt(
    'Inbound vendor callback authenticated by the Stripe signature, not a tenant token (REQ-771).',
  ),
  'GET /billing': list(),
  // The switcher's reads act on the session's user, never a workspace header (REQ-731).
  'GET /me/orgs': list(),
  // An org slug is unique install-wide, so whether one is taken is public; a workspace slug in
  // an org the caller isn't in is a 404 (org-switcher.int.test.ts, REQ-730).
  'GET /slugs/check': list({ query: { kind: 'org', slug: 'leak-probe' } }),
  // Org routes name an org by its slug; B's reads as missing to A (REQ-730).
  'POST /orgs': write(),
  'PATCH /orgs/{slug}': probe({ body: { name: 'Leak probe' } }),
  'GET /orgs/{slug}/workspaces': probe(),
  'POST /orgs/{slug}/workspaces': probe(),
  'PATCH /orgs/{slug}/workspaces/{workspaceSlug}': probe({ body: { name: 'Leak probe' } }),
  'POST /orgs/{slug}/workspaces/{workspaceSlug}/archive': probe(),
  'POST /orgs/{slug}/workspaces/{workspaceSlug}/unarchive': probe(),
  // Members of B's org, named by B's slug and B's user: missing to A (REQ-733).
  'GET /orgs/{slug}/members': probe(),
  'PATCH /orgs/{slug}/members/{userId}': probe({ body: { org_role: 'member' } }),
  'DELETE /orgs/{slug}/members/{userId}': probe(),
  'GET /orgs/{slug}/members/{userId}/removal': probe(),
  'POST /orgs/{slug}/members/{userId}/restore': probe(),
  'POST /orgs/{slug}/transfer': probe({ body: { user_id: 'usr_leak_probe' } }),
  'POST /orgs/{slug}/invites': probe({
    body: { email: 'leak@probe.example', org_role: 'member', workspaces: [] },
  }),
  'DELETE /orgs/{slug}/invites/{inviteId}': probe(),
  // B's usage, named by B's slug: missing to A, as its members are (REQ-755).
  'GET /orgs/{slug}/usage': probe(),
  // B's who-may-join policy, named by B's slug: missing to A (REQ-729).
  'GET /orgs/{slug}/access': probe(),
  'PUT /orgs/{slug}/access': probe({
    body: { mode: 'invite_only', domains: [], default_role: 'viewer' },
  }),
  'GET /orgs/{slug}/sso': probe(),
  'PUT /orgs/{slug}/sso': probe({
    body: { issuer: 'https://idp.leak.example', client_id: 'leak', client_secret: 'leak-probe' },
  }),
  'PATCH /orgs/{slug}/sso': probe({ body: { enforced: false } }),
  'DELETE /orgs/{slug}/sso': probe(),
  'POST /orgs/{slug}/sso/domains': probe({ body: { domain: 'leak-probe.example' } }),
  'POST /orgs/{slug}/sso/domains/{domain}/verify': probe(),
  'DELETE /orgs/{slug}/sso/domains/{domain}': probe(),
  // Multi mode only, as this suite runs; its env lists an operator that neither tenant is.
  'GET /operator/orgs': list({ status: [404], reason: OPERATOR_ONLY }),
  'GET /operator/orgs/{orgId}': probe(),
  'GET /operator/orgs/{orgId}/support/grants': probe(),
  'PUT /operator/orgs/{orgId}/limits': probe(),
  'POST /operator/orgs/{orgId}/suspend': probe(),
  'POST /operator/orgs/{orgId}/unsuspend': probe(),
  'GET /operator/orgs/{orgId}/support/workflows': probe(),
  'GET /operator/orgs/{orgId}/support/runs': probe(),
  'GET /operator/orgs/{orgId}/support/workspaces/{workspaceId}/runs/{runId}': probe(),
  // The session's own org's grants (REQ-781), read from the session, never the request.
  'GET /support-access': list(),
  'POST /support-access': write(),
  'POST /support-access/{grantId}/revoke': probe(),
  'POST /billing/checkout': exempt(
    "Calls Stripe for the session's own org, read from the session and never the request; this suite runs no Stripe.",
  ),
  'GET /billing/prices': exempt(
    "Reads Stripe's prices and the session's own org's subscription; this suite runs no Stripe.",
  ),
  'POST /billing/preview': exempt(
    "Calls Stripe for the session's own org, read from the session and never the request; this suite runs no Stripe.",
  ),
  'POST /billing/change': exempt(
    "Calls Stripe for the session's own org, read from the session and never the request; this suite runs no Stripe.",
  ),
  'POST /billing/portal': write({
    status: [404],
    reason:
      "A's own org has no Stripe customer yet; the org comes from the session, never the request.",
  }),
  'GET /ops/flags': list(),
  'GET /workspace/setup': list(),
  'PUT /workspace/setup': write({
    status: [409],
    reason:
      "Setup is over once A's workspace has workflows, so the write is refused before it reads.",
  }),
  'GET /workspace/members': list(),
  'PATCH /workspace/members/{userId}': probe(),
  'DELETE /workspace/members/{userId}': probe(),
  'POST /workspace/invites': write({ body: { email: 'probe@example.com' } }),
  'GET /admin/features': list(),
  'GET /settings/runtime': list(),
  'GET /settings/limits': list(),
  'GET /settings/runtime/{key}': list(),
  'PUT /settings/runtime/{key}': upsert({ body: { version: 0, value: 50 } }),
  'GET /settings/runtime/{key}/history': list(),
  'POST /settings/runtime/{key}/rollback': probe({
    // B's key has a version 1; A's history of it doesn't, so a rollback to it can't be found.
    body: { to_version: 1, version: 0 },
  }),
  'POST /settings/runtime/rollback': write({ status: [400], reason: OWN_SETTINGS }),
  'GET /settings/export': list(),
  'POST /settings/import': write({ status: [400], reason: OWN_SETTINGS }),
  'PUT /settings/org/{key}': upsert({ body: { version: 0, value: 50 } }),
  'POST /ops/client-errors': exempt('Write-only error beacon with no tenant data.'),
  'GET /ops/health': list(),
  'POST /workflows/compile': write({
    status: [422],
    reason: 'Compiles text, naming no tenant; the stub compiler refuses and nothing is stored.',
  }),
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
  'GET /workflows/{workflowId}/samples/{sampleId}': probe(),
  'PUT /workflows/{workflowId}/samples/{sampleId}': probe(),
  'DELETE /workflows/{workflowId}/samples/{sampleId}': probe(),
  'PUT /workflows/{workflowId}/pins/{nodeId}': probe(),
  'DELETE /workflows/{workflowId}/pins/{nodeId}': probe(),
  'POST /workflows/{workflowId}/sample-captures': probe(),
  'GET /workflows/{workflowId}/sample-captures/{captureId}': probe(),
  'PUT /workflows/{workflowId}/builder/presence': probe(),
  'DELETE /workflows/{workflowId}/builder/presence': probe(),
  'PUT /workflows/{workflowId}/builder/lock': probe(),
  'GET /workflows/{workflowId}/test-cases': probe(),
  'PUT /workflows/{workflowId}/test-cases/{name}': probe(),
  'DELETE /workflows/{workflowId}/test-cases/{name}': probe(),
  'POST /workflows/{workflowId}/test-cases/run': probe(),
  'GET /catalog/workflows': list(),
  'GET /workflows/{workflowId}/comments': probe(),
  'POST /workflows/{workflowId}/comments': probe(),
  'POST /workflows/{workflowId}/comments/{threadId}/resolve': probe(),
  'POST /workflows/{workflowId}/comments/{threadId}/reopen': probe(),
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
  'GET /knowledge-bases/{name}': probe(),
  'DELETE /knowledge-bases/{name}': probe(),
  'GET /knowledge-bases/{name}/documents': probe(),
  'POST /knowledge-bases/{name}/documents': probe(),
  'DELETE /knowledge-bases/{name}/documents/{id}': probe(),
  'GET /ai/eval-suites': list(),
  'GET /ai/eval-suites/{name}': probe(),
  'POST /ai/eval-suites/{name}': upsert({
    body: {
      expectedVersion: 0,
      output_schema: {
        type: 'object',
        properties: { label: { type: 'string', enum: ['a'] } },
        required: ['label'],
      },
      cases: [{ id: 'c1', input: {}, expected: { label: 'a' } }],
    },
  }),
  'GET /ai/eval-suites/{name}/versions': probe(),
  'GET /ai/eval-suites/{name}/versions/{version}': probe(),
  'POST /ai/eval-suites/{name}/runs': probe(),
  'GET /ai/eval-suites/{name}/schedule': probe(),
  'PUT /ai/eval-suites/{name}/schedule': probe({ body: { cron: '0 3 * * *' } }),
  'DELETE /ai/eval-suites/{name}/schedule': probe(),
  'GET /ai/eval-runs': list(),
  'GET /ai/eval-runs/{id}': probe(),
  'GET /ai/eval-runs/{id}/compare': probe(),
  'POST /ai/eval-runs/{id}/cancel': probe(),
  'GET /ai/insights': list(),
  'GET /ai/insights/digests': list(),
  'GET /ai/spend-anomalies': list(),
  'POST /ai/spend-anomalies/{id}/acknowledge': probe(),
  'GET /runs/{runId}/rerun/preview': probe(),
  'POST /runs/{runId}/rerun': probe(),
  'POST /bulk-actions/cancel': write({ body: { filter: { workflowId: '{workflowId}' } } }),
  'POST /bulk-actions/rerun': write({ body: { filter: { workflowId: '{workflowId}' } } }),
  'GET /bulk-actions/{bulkActionId}': probe(),
  'POST /bulk-actions/{bulkActionId}/stop': probe(),
  'GET /audit-events': list(),
  'GET /audit-events/verify': list(),
  'GET /audit-events/export': list(),
  'GET /org/audit-events': list(),
  'GET /org/audit-events/export': list(),
  'GET /approvals/decisions': list(),
  'GET /approvals/decisions/export': list(),
  'GET /approvals/sla': list(),
  'GET /approvals/stats': list(),
  'GET /workflows/{workflowId}/risk': probe(),
  'GET /workflows/{workflowId}/ai-health': probe(),
  'GET /security/posture': list(),
  'GET /security/acceptances': list(),
  'POST /security/acceptances': write({
    status: [404],
    reason: 'Refuses a warning code the posture page does not raise; stores nothing.',
  }),
  'POST /security/acceptances/{acceptanceId}/revoke': probe(),
  'GET /workflows/{workflowId}/schedule': probe(),
  'POST /workflows/{workflowId}/schedule/pause': probe(),
  'POST /workflows/{workflowId}/schedule/resume': probe(),
  'GET /workflows/{workflowId}/intake-hold': probe(),
  'PUT /workflows/{workflowId}/intake-hold': probe(),
  'DELETE /workflows/{workflowId}/intake-hold': probe(),
  // Single mode's install policy: a multi-mode api answers 404 to every caller (REQ-729).
  'GET /settings/access': list({ status: [404], reason: SINGLE_ONLY_ACCESS }),
  'PUT /settings/access': write({
    status: [404],
    reason: SINGLE_ONLY_ACCESS,
    body: { mode: 'invite_only', domains: [], default_role: 'viewer' },
  }),
  'GET /settings/retention': list(),
  'PUT /settings/retention': write(),
  'POST /runs/{runId}/erase': probe(),
  'POST /data/erasure': write(),
  'POST /sandbox/simulate': write({
    status: [422],
    reason: 'Checks the sampled definition and refuses it; a simulation stores nothing either way.',
  }),
  'POST /sandbox/simulate/live': write({
    status: [422],
    reason:
      'Simulates the definition in the body, naming no tenant; the sampled one fails validation.',
  }),
  'GET /templates': list(),
  'GET /templates/{templateId}': exempt(CATALOG),
  'GET /templates/{templateId}/thumbnail': exempt(CATALOG),
  'POST /templates/{templateId}/simulate': exempt(CATALOG),
  'POST /templates/{templateId}/instantiate': exempt(CATALOG),
  'GET /examples': list(),
  'POST /examples': write(),
  'DELETE /examples': write(),
  'POST /workflows/{workflowId}/template-preview': probe(),
  'GET /workspace-templates': list(),
  'POST /workspace-templates': write({
    status: [404],
    reason: "Names B's workflow as the template source, so it must not be found.",
    body: { workflow_id: '{workflowId}' },
  }),
  'GET /workspace-templates/{templateId}': probe(),
  'DELETE /workspace-templates/{templateId}': probe(),
  'GET /organization': list(),
  'PATCH /organization': write(),
  'GET /workspace': list(),
  'PATCH /workspace': write(),
  'GET /projects': list(),
  'POST /projects': write(),
  'PATCH /projects/{projectId}': probe({ body: { name: 'renamed by A' } }),
  'DELETE /projects/{projectId}': probe(),
  'GET /projects/{projectId}/grants': probe(),
  'PUT /projects/{projectId}/grants/{userId}': probe(),
  'DELETE /projects/{projectId}/grants/{userId}': probe(),
  'PUT /workflows/{workflowId}/project': probe(),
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
  'GET /ai/prompts/{name}': probe(),
  'POST /ai/prompts/{name}': upsert(),
  'GET /workflows/{workflowId}/git-source': probe(),
  'PUT /workflows/{workflowId}/git-source': probe(),
  'DELETE /workflows/{workflowId}/git-source': probe(),
  'GET /workflows/{workflowId}/secret-bindings': probe(),
  'PUT /workflows/{workflowId}/secret-bindings/{tenant}': probe(),
  'GET /workflows/{workflowId}/reviews': probe(),
  'POST /workflows/{workflowId}/reviews': probe(),
  'POST /workflows/{workflowId}/reviews/{reviewId}/approve': probe(),
  'POST /workflows/{workflowId}/reviews/{reviewId}/request-changes': probe(),
  'POST /workflows/{workflowId}/reviews/{reviewId}/withdraw': probe(),
  'GET /workflows/{workflowId}/reviews/{reviewId}/comments': probe(),
  'POST /workflows/{workflowId}/reviews/{reviewId}/comments': probe(),
  'GET /environment': list(),
  'POST /workflows/{workflowId}/versions/{version}/export': probe(),
  'POST /workflows/{workflowId}/promotions/preview': probe(promotion),
  'POST /workflows/{workflowId}/promotions/publish': probe(promotion),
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
  'POST /waitpoints/{waitpointId}/complete': probe(),
  'GET /stats': list(),
  'POST /api-keys': write(),
  'GET /api-keys': list(),
  'GET /api-keys/{keyId}': probe(),
  'POST /api-keys/{keyId}/revoke': probe(),
  'PUT /secrets/{name}': upsert(),
  'GET /secrets/{name}': probe(),
  'GET /secrets': list(),
  'POST /secrets/{name}/versions/{version}/revoke': probe(),
  'POST /connections/{name}/consent': probe(),
  'GET /connections/oauth/callback': exempt(
    'OAuth redirect target authenticated by its state parameter (REQ-466).',
  ),
  'POST /connections/{name}/disconnect': probe(),
  'PUT /connections/{name}': upsert({
    body: { allowed_origins: ['https://example.com'], secrets: { token: 'probe' } },
  }),
  'GET /connections/{name}': probe(),
  'GET /catalog/connections': list(),
  'GET /connections': list(),
  'GET /connections/{name}/usage': probe(),
  'POST /connections/{name}/check': probe(),
  'POST /connections/{name}/disable': probe(),
  'POST /connections/{name}/enable': probe(),
  'POST /slack/links/preview': write({ status: [422], reason: LINK_TOKEN }),
  'POST /slack/links': write({ status: [422], reason: LINK_TOKEN }),
  'GET /slack/links': list(),
  'DELETE /slack/links/{teamId}/{slackUserId}': probe(),
  'POST /approvals/email-links/preview': write({ status: [422], reason: LINK_TOKEN }),
  'POST /approvals/email-links/confirm': write({ status: [422], reason: LINK_TOKEN }),
  'POST /teams/links/preview': write({ status: [422], reason: LINK_TOKEN }),
  'POST /teams/links': write({ status: [422], reason: LINK_TOKEN }),
  'GET /teams/links': list(),
  'DELETE /teams/links/{tenantId}/{aadObjectId}': probe(),
  'GET /teams/conversations': list(),
  'PUT /integrations/{name}': upsert({
    body: {
      spec: JSON.stringify({
        openapi: '3.1.0',
        info: { title: 'A', version: '1' },
        servers: [{ url: 'https://a.example.com' }],
        paths: {
          '/a': { get: { operationId: 'a_op', responses: { 200: { description: 'ok' } } } },
        },
      }),
    },
  }),
  'GET /integrations/{name}': probe(),
  'GET /integrations': list(),
  'GET /integrations/{name}/operations/{operation_id}': probe(),
  'GET /integrations/{name}/diff': probe(),
  'PUT /integrations/{name}/mark': probe({
    body: {
      light:
        '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1 1"><rect width="1" height="1"/></svg>',
    },
  }),
  'DELETE /integrations/{name}/mark': probe(),
  'GET /integrations/{name}/mark/light.svg': probe(),
  'GET /integrations/{name}/mark/dark.svg': probe(),
  'GET /ai/connections': exempt(GATEWAY),
  'POST /ai/connections': write({
    status: [400],
    reason: 'Refuses the sampled provider connection before storing it; it names no tenant.',
  }),
  'GET /ai/connections/health': exempt(GATEWAY),
  'GET /ai/connections/{connectionId}/models': exempt(GATEWAY),
  'POST /ai/connections/{connectionId}/test': exempt(GATEWAY),
  'PUT /ai/connections/{connectionId}/enabled': exempt(GATEWAY),
  'GET /ai/connections/{connectionId}/keys': exempt(GATEWAY),
  'POST /ai/connections/{connectionId}/keys': exempt(GATEWAY),
  'POST /ai/connections/{connectionId}/keys/{keyId}/revoke': exempt(GATEWAY),
  'GET /ai/gateway-keys': exempt(GATEWAY),
  'POST /ai/gateway-keys': exempt(GATEWAY),
  'POST /ai/gateway-keys/{keyId}/revoke': exempt(GATEWAY),
  'GET /ai/run-key': list({
    status: [404],
    reason: "A's own run key, which A hasn't minted; minting is answered by the gateway.",
  }),
  'POST /ai/run-key': exempt(GATEWAY),
  'GET /ai/routes': exempt(GATEWAY),
  'GET /ai/routes/{alias}': exempt(GATEWAY),
  'POST /ai/routes/{alias}': exempt(GATEWAY),
  'POST /ai/routes/{alias}/retire': exempt(GATEWAY),
  'POST /ai/routes/{alias}/test': exempt(GATEWAY),
  'GET /ai/route-gates': list(),
  'PUT /ai/route-gates': write({ body: { gates: {}, version: 0 } }),
  'GET /ai/default-route': list(),
  'PUT /ai/default-route': exempt(GATEWAY),
  'GET /ai/requests': exempt(GATEWAY),
  'GET /ai/capture': exempt(GATEWAY),
  'PUT /ai/capture': exempt(GATEWAY),
  'GET /ai/requests/{requestId}/content': exempt(GATEWAY),
  'POST /webhooks': write(),
  'GET /webhooks': list(),
  'GET /webhooks/{webhookId}': probe(),
  'PATCH /webhooks/{webhookId}': probe({ body: { description: 'changed by A' } }),
  'DELETE /webhooks/{webhookId}': probe(),
  'POST /webhooks/{webhookId}/rotate-secret': probe(),
  'GET /webhooks/{webhookId}/deliveries': probe(),
  'POST /webhooks/{webhookId}/deliveries/{deliveryId}/redeliver': probe(),
  'POST /webhooks/{webhookId}/test': probe(),
  'GET /events': exempt('A long-lived stream; the side-channel suite (REQ-762) covers it.'),
};
