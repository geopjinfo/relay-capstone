import { z } from 'zod';
import type { GRADED_POLICIES, ResolvedFlag } from './feature-flags.js';
import { RELAY_PROFILES } from './relay-profiles.js';

export {
  FLAG_SOURCES,
  FlagsResponse,
  GRADED_POLICIES,
  GradedFlagsResponse,
  ProductionFlagsResponse,
  ResolvedFlag,
} from './feature-flags.js';
export { RELAY_PROFILES } from './relay-profiles.js';

/** `graded` keeps v1 behaviour for the pack's checks; `production` is the hosted shape (REQ-201). */
export const RelayProfile = z.enum(RELAY_PROFILES);
export type RelayProfile = z.infer<typeof RelayProfile>;

/**
 * How a flag behaves under the graded profile: `settable` flags existed at `v1.0-graded` and keep
 * their v1 default; `forced_off` flags are v2 behaviour, and setting one on under graded is a
 * startup error rather than a silent ignore, so a misconfigured stack fails loudly.
 */
export type GradedPolicy = (typeof GRADED_POLICIES)[number];

export interface FlagDefinition {
  /** A string, so tests can add rows; FlagName lists the registry's own (checked by a test). */
  readonly name: string;
  readonly description: string;
  readonly graded: GradedPolicy;
  readonly defaults: Readonly<Record<RelayProfile, boolean>>;
  /** Which processes read it; /ops/flags shows the api's view. */
  readonly readBy: readonly ('api' | 'worker')[];
  /** Omit production-only presentation flags from the graded flag response after validation, so the pinned graded /ops/flags list stays as v1 shipped it. */
  readonly reportInGraded?: false;
}

/**
 * Every boolean feature flag, in one place. A v2 feature adds its row here with `forced_off`,
 * so it can never be live under `RELAY_PROFILE=graded`.
 */
export const FLAG_REGISTRY: readonly FlagDefinition[] = [
  {
    name: 'NL_COMPILER_ENABLED',
    description: 'POST /workflows/compile, the English-to-workflow add-on (REQ-107)',
    graded: 'settable',
    defaults: { graded: false, production: false },
    readBy: ['api'],
  },
  {
    name: 'OTEL_ENABLED',
    description: 'OpenTelemetry traces to OTEL_EXPORTER_OTLP_ENDPOINT',
    graded: 'settable',
    defaults: { graded: false, production: false },
    readBy: ['api', 'worker'],
  },
  {
    name: 'RELAY_EXT_CATALOG',
    description:
      'Loads the extension node catalog beside the pack catalog, never merged into it (REQ-207)',
    graded: 'forced_off',
    defaults: { graded: false, production: false },
    readBy: ['api', 'worker'],
  },
  {
    name: 'RELAY_AI_STRUCTURED_OUTPUT',
    description:
      'The direct AI provider sends an ai node output_schema as response_format json_schema (REQ-428)',
    graded: 'forced_off',
    defaults: { graded: false, production: false },
    readBy: ['worker'],
  },
  {
    name: 'RELAY_AI_GATEWAY',
    description:
      'ai steps go through the AI gateway: needs AI_PROVIDER=prism, and under production AI_PROVIDER=prism needs this on (REQ-410, ADR-0006); the api serves the gateway request log (REQ-419)',
    graded: 'forced_off',
    defaults: { graded: false, production: false },
    readBy: ['api', 'worker'],
  },
  {
    name: 'RELAY_AI_CACHE',
    description:
      "A workflow may set ai_cache, so its ai steps' first calls ask the gateway's exact-match cache: needs RELAY_AI_GATEWAY (REQ-422)",
    graded: 'forced_off',
    defaults: { graded: false, production: false },
    reportInGraded: false,
    readBy: ['api'],
  },
  {
    name: 'RELAY_PROVIDER_CONNECTIONS',
    description: 'Workspace provider connection management (REQ-411)',
    graded: 'forced_off',
    defaults: { graded: false, production: false },
    reportInGraded: false,
    readBy: ['api'],
  },
  {
    name: 'RELAY_API_KEYS',
    description:
      'Platform routes also accept workspace API keys (rly_live_… / rly_test_…) with scopes (REQ-212)',
    graded: 'forced_off',
    defaults: { graded: false, production: true },
    readBy: ['api'],
  },
  {
    name: 'RELAY_DEMO_TOKEN_DISABLED',
    description:
      'Platform routes stop accepting RELAY_DEMO_TOKEN, so only API keys and signed-in sessions work (REQ-212, REQ-276)',
    graded: 'forced_off',
    // On by default: the token is one shared secret with every power, so it would bypass MFA.
    defaults: { graded: false, production: true },
    readBy: ['api'],
  },
  {
    name: 'RELAY_LOCAL_LOGIN',
    description:
      'Email, password and TOTP login for the console, with session cookies on platform routes (REQ-211)',
    graded: 'forced_off',
    // Off in both profiles: an operator opts in. Attempts are throttled per account (REQ-216).
    defaults: { graded: false, production: false },
    readBy: ['api'],
  },
  {
    name: 'RELAY_OIDC_LOGIN',
    description:
      'Console sign-in through an OpenID Connect provider, with session cookies on platform routes (REQ-211)',
    graded: 'forced_off',
    // Off until an operator configures a provider; it needs RELAY_OIDC_ISSUER and the client.
    defaults: { graded: false, production: false },
    readBy: ['api'],
  },
  {
    name: 'RELAY_SAML_LOGIN',
    description:
      'Console sign-in through a SAML 2.0 identity provider, install-wide, with session cookies on platform routes (REQ-737)',
    graded: 'forced_off',
    // Off until an operator configures an IdP; it needs RELAY_SAML_ENTRY_POINT, the issuer and cert.
    defaults: { graded: false, production: false },
    readBy: ['api'],
  },
  {
    name: 'RELAY_SSRF_GUARD',
    description:
      'Outbound http_request, notify and order_action calls resolve DNS once, refuse private, loopback and link-local addresses unless allowlisted, and connect only to the checked address (REQ-268)',
    graded: 'forced_off',
    defaults: { graded: false, production: true },
    readBy: ['worker'],
  },
  {
    name: 'RELAY_LIVE_EDIT',
    description:
      'Editing a published workflow changes only its draft; the published version keeps serving triggers and hooks until the next publish (REQ-220)',
    graded: 'forced_off',
    // Off until an operator opts in: an edit that keeps serving is a change in what PUT means.
    defaults: { graded: false, production: false },
    readBy: ['api'],
  },
  {
    name: 'RELAY_BUILDER_PRESENCE',
    description:
      'Builder presence: avatars of who else has a workflow open and a soft edit lock that warns a second editor and can be taken over; saves never read it (REQ-330)',
    graded: 'forced_off',
    defaults: { graded: false, production: false },
    readBy: ['api'],
    reportInGraded: false,
  },
  {
    name: 'RELAY_SECRETS',
    description:
      'The secrets store: per-workspace values sealed under a data key wrapped by RELAY_SECRETS_KEK, managed at /secrets (REQ-223)',
    graded: 'forced_off',
    // Off until an operator provides a KEK. The worker reads it to resolve references at step time.
    defaults: { graded: false, production: false },
    readBy: ['api', 'worker'],
  },
  {
    name: 'RELAY_STEP_COMMENTS',
    description:
      'Review comments on steps: threads on a workflow step with replies, resolve and reopen, and @email mentions of workspace members (REQ-331)',
    graded: 'forced_off',
    defaults: { graded: false, production: false },
    readBy: ['api'],
    reportInGraded: false,
  },
  {
    name: 'RELAY_SCHEDULES',
    description:
      'Published schedule triggers fire: every api replica polls due schedules with SKIP LOCKED and starts each occurrence once (REQ-233)',
    graded: 'forced_off',
    defaults: { graded: false, production: true },
    readBy: ['api'],
  },
  {
    name: 'RELAY_TRIGGER_IDEMPOTENCY',
    description:
      'POST /workflows/{id}/trigger honours an Idempotency-Key header: the same key and body within 24 h return the first run (REQ-229)',
    graded: 'forced_off',
    defaults: { graded: false, production: true },
    readBy: ['api'],
  },
  {
    name: 'RELAY_NO_SELF_APPROVAL',
    description:
      'A signed-in person may not approve or reject a run they started themselves (REQ-214)',
    graded: 'forced_off',
    defaults: { graded: false, production: false },
    readBy: ['api'],
  },
  {
    name: 'RELAY_SECURITY_HEADERS',
    description:
      'HSTS, X-Frame-Options, COOP, CORP and a deny-all CSP on api responses, for an api served over TLS (REQ-269)',
    graded: 'forced_off',
    defaults: { graded: false, production: true },
    readBy: ['api'],
  },
  {
    name: 'RELAY_DOCS_AUTH',
    description:
      '/docs needs the demo token, an API key or a session cookie, like a platform route (REQ-269)',
    graded: 'forced_off',
    defaults: { graded: false, production: true },
    readBy: ['api'],
  },
  {
    name: 'RELAY_WORKFLOW_USAGE',
    description:
      'A workflow definition may carry a usage block (when_to_use, input_schema, examples, returns) for callers, checked at publish (REQ-620); triggers refuse input that does not match its input_schema (REQ-622)',
    graded: 'forced_off',
    // A workflow opts in by declaring input_schema, so on by default in production.
    defaults: { graded: false, production: true },
    readBy: ['api'],
  },
  {
    name: 'RELAY_RATE_LIMITS',
    description:
      'Fixed-window request limits in Postgres: /hooks per client address and per workflow, platform routes per API key; over the limit is 429 rate_limited (REQ-260)',
    graded: 'forced_off',
    defaults: { graded: false, production: true },
    readBy: ['api'],
  },
  {
    name: 'RELAY_ENFORCE_LIMITS',
    description:
      "A definition's limits are enforced: an AI step fails with ai_token_cap once the run has spent max_ai_tokens (REQ-234)",
    graded: 'forced_off',
    // On by default (REQ-276): a definition's limits are a control, not a hint.
    defaults: { graded: false, production: true },
    readBy: ['api', 'worker'],
  },
  {
    name: 'RELAY_EVENT_STREAM',
    description:
      'GET /events: run status changes as server-sent events, resumable with Last-Event-ID, closed when the caller loses access (REQ-235)',
    graded: 'forced_off',
    defaults: { graded: false, production: true },
    readBy: ['api'],
  },
  {
    name: 'RELAY_QUEUE_ADMISSION',
    description:
      'A trigger that would start a run is refused with 503 queue_full and Retry-After while RELAY_MAX_READY_JOBS due jobs are already waiting for a worker (REQ-261)',
    graded: 'forced_off',
    defaults: { graded: false, production: true },
    readBy: ['api'],
  },
  {
    name: 'RELAY_INTAKE_HOLD',
    description:
      "Intake hold: PUT/DELETE /workflows/{id}/intake-hold pauses a workflow's new runs (accepted, parked unclaimed) and releases them in order; a held workflow refuses retryable triggers with 503 queue_full past RELAY_MAX_HELD_RUNS (REQ-385)",
    graded: 'forced_off',
    defaults: { graded: false, production: false },
    readBy: ['api'],
    reportInGraded: false,
  },
  {
    name: 'RELAY_PRIORITY',
    description:
      'A trigger may set priority: "high", whose runs sort ahead of older due work by RELAY_PRIORITY_OFFSET_SECONDS (REQ-265)',
    graded: 'forced_off',
    defaults: { graded: false, production: false },
    readBy: ['api'],
  },
  {
    name: 'RELAY_RETENTION',
    description:
      'Run retention per workspace: an admin sets how many days a finished run is kept, and the api purges older ones in batches (REQ-267)',
    graded: 'forced_off',
    // On by default: with no retention set, which is the default, nothing is purged (D-123).
    defaults: { graded: false, production: true },
    readBy: ['api'],
  },
  {
    name: 'RELAY_USAGE_METERING',
    description:
      'Usage metering per org: the api rolls runs, steps and AI spend into daily counters and recounts them from source rows (REQ-751)',
    graded: 'forced_off',
    defaults: { graded: false, production: false },
    readBy: ['api'],
    reportInGraded: false,
  },
  {
    name: 'RELAY_ORG_SSO',
    description:
      'Per-org SSO in multi mode: an org brings its own OIDC provider and proves its email domains in DNS (REQ-736)',
    graded: 'forced_off',
    defaults: { graded: false, production: false },
    readBy: ['api'],
    reportInGraded: false,
  },
  {
    name: 'RELAY_BILLING',
    description:
      'Stripe billing: a signed Stripe webhook keeps each org subscription and plan (REQ-771)',
    graded: 'forced_off',
    defaults: { graded: false, production: false },
    readBy: ['api'],
    reportInGraded: false,
  },
  {
    name: 'RELAY_NOTIFY_WAKE',
    description:
      'Workers LISTEN for jobs that become claimable and claim them at once; polling stays as the fallback (REQ-236)',
    graded: 'forced_off',
    defaults: { graded: false, production: true },
    readBy: ['worker'],
  },
  {
    name: 'RELAY_WEBHOOKS',
    description:
      'Outbound webhooks: endpoints at /webhooks get signed run events (Standard Webhooks), retried for about three days; needs RELAY_SECRETS for the signing secrets (REQ-237)',
    graded: 'forced_off',
    // Off by default: it needs RELAY_SECRETS, which needs an operator's KEK.
    defaults: { graded: false, production: false },
    readBy: ['api', 'worker'],
  },
  {
    name: 'RELAY_RECOVERY',
    description: 'Preview and recover a failed run from its committed prefix (REQ-581)',
    graded: 'forced_off',
    defaults: { graded: false, production: false },
    readBy: ['api'],
  },
  {
    name: 'RELAY_SETUP_WIZARD',
    description: 'First-run setup for production workspace owners (REQ-431)',
    graded: 'forced_off',
    defaults: { graded: false, production: false },
    readBy: ['api'],
    reportInGraded: false,
  },
  {
    name: 'RELAY_FAILURE_ROUTING',
    description:
      'Failure routing: a workflow may name an on_failure workflow, which the api starts once for each failed run, and GET /stats/failures groups failed runs by error code (REQ-238)',
    graded: 'forced_off',
    defaults: { graded: false, production: false },
    readBy: ['api'],
  },
  {
    name: 'RELAY_AI_INPUT_GUARD',
    description:
      'Injection guard on AI steps: a workflow may declare guards.ai_input (record, block or require_approval), and its ai steps check what their templates pulled in with fixed rules (REQ-499)',
    graded: 'forced_off',
    defaults: { graded: false, production: false },
    readBy: ['api'],
  },
  {
    name: 'RELAY_WORKSPACE_PROJECTS',
    description:
      'Organization, workspace and project management and workflow project filters (REQ-448)',
    graded: 'forced_off',
    defaults: { graded: false, production: false },
    readBy: ['api'],
    reportInGraded: false,
  },
  {
    name: 'RELAY_ADMIN_INTEGRATIONS',
    description:
      'Explain disabled integration sections in Admin using the API boot flags (REQ-437)',
    graded: 'forced_off',
    defaults: { graded: false, production: false },
    readBy: ['api'],
    reportInGraded: false,
  },
  {
    name: 'RELAY_SUPPORT_DESK',
    description: 'Support desk showcase in the console (REQ-548)',
    graded: 'forced_off',
    defaults: { graded: false, production: false },
    readBy: ['api'],
    reportInGraded: false,
  },
  {
    name: 'RELAY_CONNECTIONS',
    description:
      'Connections: typed credentials managed at /connections, each bound to the origins an admin allowed; needs RELAY_SECRETS for the sealed credentials (REQ-460)',
    graded: 'forced_off',
    // Off by default: it needs RELAY_SECRETS, which needs an operator's KEK.
    defaults: { graded: false, production: false },
    readBy: ['api', 'worker'],
    reportInGraded: false,
  },
  {
    name: 'RELAY_APPROVAL_POLICIES',
    description:
      'Versioned approval policies per gate: N-of-M votes and named approvers, applied in the decision transaction (REQ-287)',
    graded: 'forced_off',
    defaults: { graded: false, production: false },
    readBy: ['api'],
    reportInGraded: false,
  },
  {
    name: 'RELAY_SLACK_APPROVALS',
    description:
      'Slack approvals: people link their Slack account to act as their Relay user there; needs sign-in and RELAY_WEBHOOKS (REQ-461)',
    graded: 'forced_off',
    // Off by default: it needs a Slack app's signing secret and the console's public URL.
    defaults: { graded: false, production: false },
    readBy: ['api', 'worker'],
    reportInGraded: false,
  },
  {
    name: 'RELAY_EMAIL_APPROVALS',
    description:
      'Email approvals: approval emails carry signed Approve and Reject links that open a confirm step for the signed-in person they were sent to; needs RELAY_APPROVAL_LINK_SECRET on api and workers, sign-in, and RELAY_PUBLIC_URL on workers (REQ-464)',
    graded: 'forced_off',
    // Off by default: it needs a link secret shared by the api and workers.
    defaults: { graded: false, production: false },
    readBy: ['api', 'worker'],
    reportInGraded: false,
  },
  {
    name: 'RELAY_TEAMS_APPROVALS',
    description:
      'Teams approvals: a registered Teams bot posts pending approvals and takes Approve and Reject from linked people; needs sign-in and RELAY_WEBHOOKS (REQ-462)',
    graded: 'forced_off',
    // Off by default: it needs a Bot Framework app registration and the console's public URL.
    defaults: { graded: false, production: false },
    readBy: ['api', 'worker'],
    reportInGraded: false,
  },
  {
    name: 'RELAY_OPENAPI_IMPORT',
    description:
      'Integrations imported from OpenAPI 3.0 or 3.1 specs at /integrations: each operation becomes a typed step with a linear run-time check (REQ-493); workers run call_operation steps (REQ-494)',
    graded: 'forced_off',
    defaults: { graded: false, production: false },
    readBy: ['api', 'worker'],
    reportInGraded: false,
  },
  {
    name: 'RELAY_COST_LEDGER',
    description:
      'AI cost ledger: workers record each model call with its tokens and cost in micro-dollars, from the provider when it says, else the versioned price table; the api serves the spend at /stats/ai-spend (REQ-281)',
    graded: 'forced_off',
    defaults: { graded: false, production: false },
    readBy: ['api', 'worker'],
    reportInGraded: false,
  },
  {
    name: 'RELAY_AI_BUDGETS',
    description:
      "AI budgets: monthly spend limits per workspace and per workflow and a per-run cap, kept nested, set at /ai/budgets with this month's spend from the cost ledger; workers hold each AI step's most expensive outcome against them and fail it ai_budget_exceeded when it doesn't fit; needs RELAY_COST_LEDGER (REQ-417)",
    graded: 'forced_off',
    defaults: { graded: false, production: false },
    readBy: ['api', 'worker'],
    reportInGraded: false,
  },
  {
    name: 'RELAY_TEMPLATES',
    description: 'Workflow templates and the /templates routes (REQ-340, REQ-341)',
    graded: 'forced_off',
    defaults: { graded: false, production: false },
    readBy: ['api'],
    reportInGraded: false,
  },
  {
    name: 'RELAY_AGENT_NODE',
    description:
      "The extension catalog's agent node may be published: a bounded loop where every model turn and tool call is its own step, and tools that write wait for an approval per call; needs RELAY_EXT_CATALOG (REQ-286)",
    graded: 'forced_off',
    defaults: { graded: false, production: false },
    readBy: ['api'],
    reportInGraded: false,
  },
  {
    name: 'RELAY_RETRY_POLICIES',
    description:
      'Node retry policies: versioned attempts, backoff and retryable codes per node, kept outside the definition and pinned per run; the api needs every live worker to read them (REQ-584)',
    graded: 'forced_off',
    defaults: { graded: false, production: false },
    readBy: ['api', 'worker'],
    reportInGraded: false,
  },
  {
    name: 'RELAY_MCP_CLIENT',
    description:
      "MCP client: mcp connections name an MCP server's Streamable HTTP endpoint and the tools workflows may call there, with only the admin's read-only list skipping a per-call approval; needs RELAY_CONNECTIONS (REQ-470)",
    graded: 'forced_off',
    defaults: { graded: false, production: false },
    readBy: ['api', 'worker'],
    reportInGraded: false,
  },
  {
    name: 'RELAY_INBOUND_EMAIL',
    description:
      "Inbound email trigger: a workflow's webhook takes Postmark's inbound posts at /hooks/{id}/email/postmark, parsed to trigger.body (REQ-468)",
    graded: 'forced_off',
    defaults: { graded: false, production: false },
    readBy: ['api'],
    reportInGraded: false,
  },
  {
    name: 'RELAY_GIT_WORKFLOWS',
    description:
      "Workflows kept in Git: /workflows/{id}/git-source links a workflow to a file in a repository, and a linked workflow refuses definition edits that don't send the Relay-Git-Commit header (REQ-504)",
    graded: 'forced_off',
    defaults: { graded: false, production: false },
    readBy: ['api'],
    reportInGraded: false,
  },
  {
    name: 'RELAY_SECRET_BINDINGS',
    description:
      "Per-tenant secret bindings: an API key can carry a tenant, and /workflows/{id}/secret-bindings maps the secret names a workflow references to that tenant's own secrets, pinned on each run the key starts; needs RELAY_SECRETS (REQ-384)",
    graded: 'forced_off',
    // Off by default: it needs RELAY_SECRETS, which needs an operator's KEK.
    defaults: { graded: false, production: false },
    readBy: ['api'],
    reportInGraded: false,
  },
  {
    name: 'RELAY_DRAFT_REVIEW',
    description:
      'Draft review: /workflows/{id}/reviews asks for a review of the stored draft, another member approves or asks for changes, and with publish_requires_review on, publish needs an approved review of the exact draft (REQ-591)',
    graded: 'forced_off',
    defaults: { graded: false, production: false },
    readBy: ['api'],
    reportInGraded: false,
  },
  {
    name: 'RELAY_DEMO_ACCOUNT',
    description:
      'Hosted trial demo account: the one account RELAY_DEMO_ACCOUNT_EMAIL names signs in with its password alone while its workspace role is editor or below, with failed sign-ins counted per account and address (REQ-652)',
    graded: 'forced_off',
    defaults: { graded: false, production: false },
    readBy: ['api'],
    reportInGraded: false,
  },
  {
    name: 'RELAY_HOSTED_DEMO',
    description:
      'Hosted trial: the open /demo api, where a passwordless visitor token starts the allowed seeded workflows under per-visitor and pool limits, and reads and decides only the runs it started (REQ-486)',
    graded: 'forced_off',
    defaults: { graded: false, production: false },
    readBy: ['api'],
    reportInGraded: false,
  },
  {
    name: 'RELAY_AI_NODE_MODELS',
    description:
      'ai nodes and agent turns may ask for a model other than AI_MODEL: AI_NODE_MODELS maps workflow_id/node_id to a model on AI_MODEL_ALLOWLIST, and a model off the list refuses start (REQ-289)',
    graded: 'forced_off',
    defaults: { graded: false, production: false },
    readBy: ['worker'],
    reportInGraded: false,
  },
  {
    name: 'RELAY_SAMPLE_CAPTURE',
    description:
      'Sample capture sessions: a builder user opens a single-use, ten-minute /capture/{token} URL whose one request becomes a trigger sample and starts no run; /hooks is unchanged (REQ-336)',
    graded: 'forced_off',
    defaults: { graded: false, production: false },
    readBy: ['api'],
    reportInGraded: false,
  },
  {
    name: 'RELAY_EVAL_SUITES',
    description:
      'Eval suites and runs: versioned prompt, output_schema, model and labelled cases per workspace at /ai/eval-suites, run by the worker (REQ-283)',
    graded: 'forced_off',
    defaults: { graded: false, production: false },
    readBy: ['api', 'worker'],
    reportInGraded: false,
  },
  {
    name: 'RELAY_SUBWORKFLOWS',
    description:
      "The extension catalog's call_workflow node may be published: a step starts another published workflow of the workspace as a child run, at most 3 calls deep, and waits for its result; needs RELAY_EXT_CATALOG. The api's child-run router starts each child, delivers its end and cancels a child its parent no longer waits for",
    graded: 'forced_off',
    defaults: { graded: false, production: false },
    readBy: ['api'],
    reportInGraded: false,
  },
  {
    name: 'RELAY_SPEND_ANOMALIES',
    description:
      "AI spend anomaly flags: an hourly api sweep judges yesterday's spend and cost per run of each workflow and model against its 28-day median (robust z-score 3.5, $1 floor), judged once per day from daily rollups, records each flag with its driver, queues an ai.spend_anomaly delivery and serves /ai/spend-anomalies for acknowledging; needs RELAY_COST_LEDGER (REQ-598)",
    graded: 'forced_off',
    defaults: { graded: false, production: false },
    readBy: ['api'],
    reportInGraded: false,
  },
  {
    name: 'RELAY_PROMPT_REGISTRY',
    description:
      'Prompt registry: /ai/prompts keeps a workspace\'s prompts as versions addressed by their sha256, an ai or agent node\'s prompt may be {"$prompt": "<sha256>"}, and publish freezes the text into the version (REQ-282)',
    graded: 'forced_off',
    defaults: { graded: false, production: false },
    readBy: ['api'],
    reportInGraded: false,
  },
  {
    name: 'RELAY_KNOWLEDGE_BASE',
    description:
      'Knowledge bases at /knowledge-bases: upload text documents, chunked and embedded with EMBEDDINGS_PROVIDER into pgvector, and the retrieve step that searches them (with RELAY_EXT_CATALOG); set on the api and every worker with the same EMBEDDINGS_* settings; needs the pgvector tables (REQ-475)',
    graded: 'forced_off',
    defaults: { graded: false, production: false },
    readBy: ['api', 'worker'],
    reportInGraded: false,
  },
  {
    name: 'RELAY_PROMOTIONS',
    description:
      'Promotion between deployments: export a published version with its secret and connection names, then preview and publish it in a later environment (REQ-590)',
    graded: 'forced_off',
    defaults: { graded: false, production: false },
    readBy: ['api'],
    reportInGraded: false,
  },
  {
    name: 'RELAY_SANDBOX_LIVE_AI',
    description:
      "A signed-in editor may run a simulation's ai steps on the real model: each call goes through the step's gateway route (else the workspace default) as the workspace run key, at most 10 per simulation, with one audit row; every other step stays simulated. Needs RELAY_AI_GATEWAY and RELAY_PROVIDER_CONNECTIONS (REQ-338)",
    graded: 'forced_off',
    defaults: { graded: false, production: false },
    readBy: ['api'],
    reportInGraded: false,
  },
  {
    name: 'RELAY_AI_INSIGHTS',
    description:
      "AI spend insights: GET /ai/insights reads the last week's ledger, forecast and open spend flags and answers the facts, candidate savings (repair calls, a cheaper model the workspace already runs, budgets, flags) and a plain summary; suggestions link to settings and are never applied; needs RELAY_COST_LEDGER (REQ-599)",
    graded: 'forced_off',
    defaults: { graded: false, production: false },
    readBy: ['api'],
    reportInGraded: false,
  },
  {
    name: 'RELAY_AI_DRIFT',
    description:
      "AI step drift alerts: an hourly api sweep judges yesterday's repaired and schema-failed share of each ai node's ended steps against its 7 days before (at least 20 and 50 steps, 0.10 higher and twice the rate), records each flag once, queues an ai.health_drift delivery and shows it on the workflow page (REQ-376)",
    graded: 'forced_off',
    defaults: { graded: false, production: false },
    readBy: ['api'],
    reportInGraded: false,
  },
  {
    name: 'RELAY_APPROVAL_RECEIPTS',
    description:
      "Approval receipts: approvals carry context_sha256, approve and reject refuse a Relay-Context-SHA256 header that doesn't match it, and each decision appends to its run's receipt chain at /runs/{runId}/approval-receipts (REQ-383)",
    graded: 'forced_off',
    defaults: { graded: false, production: false },
    readBy: ['api'],
    reportInGraded: false,
  },
  {
    name: 'RELAY_EXAMPLES',
    description:
      'Example workflows: /examples loads the showcase templates as drafts tagged Example and removes the ones still untouched in one call; needs RELAY_TEMPLATES (REQ-346)',
    graded: 'forced_off',
    defaults: { graded: false, production: false },
    readBy: ['api'],
    reportInGraded: false,
  },
  {
    name: 'RELAY_GATEWAY_KEYS',
    description:
      'Admins mint and revoke gateway keys for apps outside Relay at /ai/gateway-keys, audited (REQ-423); needs RELAY_PROVIDER_CONNECTIONS',
    graded: 'forced_off',
    defaults: { graded: false, production: false },
    readBy: ['api'],
    reportInGraded: false,
  },
  {
    name: 'RELAY_WORKSPACE_TEMPLATES',
    description:
      'Workspace templates: save a workflow as a template only this workspace sees, after a preview with secrets stripped and samples anonymised; needs RELAY_TEMPLATES (REQ-345)',
    graded: 'forced_off',
    defaults: { graded: false, production: false },
    readBy: ['api'],
    reportInGraded: false,
  },
  {
    name: 'RELAY_AI_INSIGHTS_WORDING',
    description:
      "AI spend insights: each weekly digest's summary is worded by the workspace's default route, called with its run key, and kept only when every figure in it is one of the computed facts, else the template stays; needs RELAY_AI_INSIGHTS, RELAY_AI_GATEWAY, RELAY_PROVIDER_CONNECTIONS and RELAY_SECRETS (REQ-599)",
    graded: 'forced_off',
    defaults: { graded: false, production: false },
    readBy: ['api'],
    reportInGraded: false,
  },
  {
    name: 'RELAY_CONCURRENCY_KEYS',
    description:
      'A trigger may set concurrency: { key, limit }, and at most limit runs of one key hold a worker lease at once while other keys run past them (REQ-264)',
    graded: 'forced_off',
    defaults: { graded: false, production: false },
    readBy: ['api', 'worker'],
    reportInGraded: false,
  },
  {
    name: 'RELAY_FAIR_CLAIM',
    description:
      'Multi-tenant fair share: the worker claims the oldest due job of the org with the fewest live leases, then the one served longest ago, under RELAY_FAIR_ORG_CAP when set (REQ-742); not with RELAY_CONCURRENCY_KEYS or RELAY_CLAIM_BATCH above 1',
    graded: 'forced_off',
    defaults: { graded: false, production: false },
    readBy: ['worker'],
    reportInGraded: false,
  },
  {
    name: 'RELAY_THROTTLE_KEYS',
    description:
      'A trigger may set throttle: { key, limit, period_seconds }, and at most limit runs of one key start per window while the rest wait in the queue (REQ-266); needs RELAY_CONCURRENCY_KEYS',
    graded: 'forced_off',
    defaults: { graded: false, production: false },
    readBy: ['api', 'worker'],
    reportInGraded: false,
  },
  {
    name: 'RELAY_BYOK',
    description:
      "The trial's add-ons on the caller's own model key: the NL compiler and a gateway chat, called through Prism-lite's byok key with the key sent per request and kept nowhere, under hourly and in-flight caps and a short model list, for signed-in editors and, with RELAY_HOSTED_DEMO, demo visitors (REQ-653); needs RELAY_BYOK_GATEWAY_URL, RELAY_BYOK_GATEWAY_KEY and RELAY_BYOK_MODELS",
    graded: 'forced_off',
    defaults: { graded: false, production: false },
    readBy: ['api'],
    reportInGraded: false,
  },
];

/** The registry's flag names in order, so a typo in a flagOn call doesn't compile (a test checks they match). */
export const FLAG_NAMES = [
  'NL_COMPILER_ENABLED',
  'OTEL_ENABLED',
  'RELAY_EXT_CATALOG',
  'RELAY_AI_STRUCTURED_OUTPUT',
  'RELAY_AI_GATEWAY',
  'RELAY_AI_CACHE',
  'RELAY_PROVIDER_CONNECTIONS',
  'RELAY_API_KEYS',
  'RELAY_DEMO_TOKEN_DISABLED',
  'RELAY_LOCAL_LOGIN',
  'RELAY_OIDC_LOGIN',
  'RELAY_SAML_LOGIN',
  'RELAY_SSRF_GUARD',
  'RELAY_LIVE_EDIT',
  'RELAY_BUILDER_PRESENCE',
  'RELAY_SECRETS',
  'RELAY_STEP_COMMENTS',
  'RELAY_SCHEDULES',
  'RELAY_TRIGGER_IDEMPOTENCY',
  'RELAY_NO_SELF_APPROVAL',
  'RELAY_SECURITY_HEADERS',
  'RELAY_DOCS_AUTH',
  'RELAY_WORKFLOW_USAGE',
  'RELAY_RATE_LIMITS',
  'RELAY_ENFORCE_LIMITS',
  'RELAY_EVENT_STREAM',
  'RELAY_QUEUE_ADMISSION',
  'RELAY_INTAKE_HOLD',
  'RELAY_PRIORITY',
  'RELAY_RETENTION',
  'RELAY_USAGE_METERING',
  'RELAY_ORG_SSO',
  'RELAY_BILLING',
  'RELAY_NOTIFY_WAKE',
  'RELAY_WEBHOOKS',
  'RELAY_RECOVERY',
  'RELAY_SETUP_WIZARD',
  'RELAY_FAILURE_ROUTING',
  'RELAY_AI_INPUT_GUARD',
  'RELAY_WORKSPACE_PROJECTS',
  'RELAY_ADMIN_INTEGRATIONS',
  'RELAY_SUPPORT_DESK',
  'RELAY_CONNECTIONS',
  'RELAY_APPROVAL_POLICIES',
  'RELAY_SLACK_APPROVALS',
  'RELAY_EMAIL_APPROVALS',
  'RELAY_TEAMS_APPROVALS',
  'RELAY_OPENAPI_IMPORT',
  'RELAY_COST_LEDGER',
  'RELAY_AI_BUDGETS',
  'RELAY_TEMPLATES',
  'RELAY_AGENT_NODE',
  'RELAY_RETRY_POLICIES',
  'RELAY_MCP_CLIENT',
  'RELAY_INBOUND_EMAIL',
  'RELAY_GIT_WORKFLOWS',
  'RELAY_SECRET_BINDINGS',
  'RELAY_DRAFT_REVIEW',
  'RELAY_DEMO_ACCOUNT',
  'RELAY_HOSTED_DEMO',
  'RELAY_AI_NODE_MODELS',
  'RELAY_SAMPLE_CAPTURE',
  'RELAY_EVAL_SUITES',
  'RELAY_SUBWORKFLOWS',
  'RELAY_SPEND_ANOMALIES',
  'RELAY_PROMPT_REGISTRY',
  'RELAY_KNOWLEDGE_BASE',
  'RELAY_PROMOTIONS',
  'RELAY_SANDBOX_LIVE_AI',
  'RELAY_AI_INSIGHTS',
  'RELAY_AI_DRIFT',
  'RELAY_APPROVAL_RECEIPTS',
  'RELAY_EXAMPLES',
  'RELAY_GATEWAY_KEYS',
  'RELAY_WORKSPACE_TEMPLATES',
  'RELAY_AI_INSIGHTS_WORDING',
  'RELAY_CONCURRENCY_KEYS',
  'RELAY_FAIR_CLAIM',
  'RELAY_THROTTLE_KEYS',
  'RELAY_BYOK',
] as const;
export type FlagName = (typeof FLAG_NAMES)[number];

/** One resolved flag's value; a name the process doesn't read is off. */
export function flagOn(flags: readonly ResolvedFlag[], name: FlagName): boolean {
  return flags.some((f) => f.name === name && f.value);
}

export type ProfileResult =
  | { readonly ok: true; readonly profile: RelayProfile; readonly flags: readonly ResolvedFlag[] }
  | { readonly ok: false; readonly issues: readonly { path: string; message: string }[] };

type Env = Readonly<Record<string, string | undefined>>;

/**
 * Resolves the profile and the flags one process reads. Production builds set
 * NODE_ENV=production, so an unset profile there is refused rather than guessed (REQ-201).
 */
export function resolveProfile(
  env: Env,
  reader: 'api' | 'worker',
  registry: readonly FlagDefinition[] = FLAG_REGISTRY,
): ProfileResult {
  const issues: { path: string; message: string }[] = [];
  const raw = env['RELAY_PROFILE'];
  let profile: RelayProfile = 'graded';
  if (raw === undefined || raw === '') {
    if (env['NODE_ENV'] === 'production') {
      issues.push({
        path: 'RELAY_PROFILE',
        message: 'is required when NODE_ENV=production (graded or production)',
      });
    }
  } else {
    const parsed = RelayProfile.safeParse(raw);
    if (parsed.success) profile = parsed.data;
    else issues.push({ path: 'RELAY_PROFILE', message: 'must be graded or production' });
  }

  const flags: ResolvedFlag[] = [];
  for (const def of registry) {
    if (!def.readBy.includes(reader)) continue;
    const value = env[def.name];
    if (value !== undefined && value !== 'true' && value !== 'false') {
      issues.push({ path: def.name, message: 'must be true or false' });
      continue;
    }
    const on = value === undefined ? def.defaults[profile] : value === 'true';
    if (on && profile === 'graded' && def.graded === 'forced_off') {
      issues.push({ path: def.name, message: 'can not be on under RELAY_PROFILE=graded' });
      continue;
    }
    if (profile === 'graded' && def.reportInGraded === false) continue;
    flags.push({
      name: def.name,
      value: on,
      source: value === undefined ? 'default' : 'env',
      graded: def.graded,
      description: def.description,
    });
  }
  return issues.length > 0 ? { ok: false, issues } : { ok: true, profile, flags };
}
