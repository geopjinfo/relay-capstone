import type { ColumnType, Generated } from 'kysely';

// Hand-written to match the migrations. Rows never leave the repositories.

type Timestamp = ColumnType<Date, Date | string, Date | string>;
type CreatedAt = ColumnType<Date, Date | string | undefined, never>;
type Defaulted<T> = ColumnType<T, T | undefined, T>;
type Json = ColumnType<unknown, string, string>;

/** Why the limits sweeper cancelled a run (REQ-234, migration 0025). */
export const CANCEL_REASONS = ['run_timeout', 'queue_ttl_expired'] as const;
export type CancelReason = (typeof CANCEL_REASONS)[number];
/** The run error a limit cancel records, the same whichever side ends the run (D-381). */
export const CANCEL_REASON_ERRORS: Readonly<
  Record<CancelReason, { readonly code: CancelReason; readonly message: string }>
> = {
  run_timeout: { code: 'run_timeout', message: 'Run exceeded limits.timeout_seconds' },
  queue_ttl_expired: {
    code: 'queue_ttl_expired',
    message: 'Run waited in the queue longer than its time to live',
  },
};

export type RunStatusColumn =
  'queued' | 'running' | 'waiting_approval' | 'succeeded' | 'failed' | 'cancelled';
export type StepStatusColumn =
  'dispatching' | 'retry_wait' | 'waiting' | 'succeeded' | 'failed' | 'cancelled';
export type ApprovalStatusColumn = 'pending' | 'approved' | 'rejected' | 'closed';
export type JobStateColumn = 'ready' | 'leased' | 'parked' | 'done';

export interface WorkflowsTable {
  id: string;
  name: string;
  description: string | null;
  status: 'draft' | 'published';
  definition: Json;
  created_at: CreatedAt;
  updated_at: Defaulted<Date>;
  published_at: Timestamp | null;
  workspace_id: Defaulted<string>;
  project_id: Defaulted<string>;
  /** The version that serves triggers; null exactly when the workflow is a draft (REQ-220). */
  published_version: number | null;
  /** The definition's own id, unique per workspace; equals `id` in single mode (REQ-705). */
  slug: Defaulted<string>;
}

export interface RunsTable {
  id: string;
  workflow_id: string;
  definition_snapshot: Json;
  status: Defaulted<RunStatusColumn>;
  trigger_type: 'manual' | 'webhook' | 'schedule' | 'on_failure' | 'call_workflow';
  input: ColumnType<unknown, string | undefined, string>;
  current_node_id: string | null;
  steps_executed: Defaulted<number>;
  ai_tokens_used: Defaulted<number>;
  /** The budget balance a recovered run inherited; stats subtract it from the child's usage. */
  recovery_inherited_ai_tokens: Defaulted<number>;
  error: ColumnType<unknown, string | null, string | null>;
  cancel_requested_at: Timestamp | null;
  /** REQ-234: why the limits sweeper cancelled it; null for a person's cancel. */
  cancel_reason: CancelReason | null;
  reclaim_count: Defaulted<number>;
  trace_id: string | null;
  trace_parent: string | null;
  created_at: CreatedAt;
  started_at: Timestamp | null;
  finished_at: Timestamp | null;
  workspace_id: Defaulted<string>;
  /** Secret name to the version this run uses (REQ-223); `{}` when it references none. */
  secret_pins: ColumnType<unknown, string | undefined, string>;
  /** Connection name to the version this run uses (REQ-460); `{}` when it references none. */
  connection_pins: ColumnType<unknown, string | undefined, string>;
  /** AI route name to the version this run pinned on first use (REQ-416); `{}` when none. */
  route_pins: ColumnType<unknown, string | undefined, string>;
  /** Engine features the claiming worker must declare (REQ-223b, D-313); `{}` when none. */
  required_features: Defaulted<string[]>;
  /** The schedule occurrence a `schedule` run fired for (REQ-233); null for other runs. */
  scheduled_for: ColumnType<Date | null, Date | string | null | undefined, Date | string | null>;
  /** The person who started a manual run (REQ-214); null for webhooks, tokens and keys. */
  triggered_by_user_id: Defaulted<string | null>;
  rerun_of: Defaulted<string | null>;
  /** The source failure claimed by a run created by the failures consumer (REQ-238). */
  failure_of: Defaulted<string | null>;
  /** The version the run started from; null for runs from before versions (REQ-220). */
  workflow_version: number | null;
  /** Bumped by the change feed trigger on each status change (REQ-235). */
  event_seq: Defaulted<number>;
  recovery_of: Defaulted<string | null>;
  recovery_failure_of: Defaulted<string | null>;
  recovery_continuation: ColumnType<unknown, string | null | undefined, string | null>;
  /** Node id to model, pinned at the run's first claim with RELAY_AI_NODE_MODELS on (REQ-289). */
  ai_node_models: ColumnType<unknown, string | null | undefined, string | null>;
  /** The tenant and the names its bindings replaced (REQ-384); null for every other run. */
  secret_binding: ColumnType<unknown, string | null | undefined, string | null>;
  /** Stamped by the insert trigger from the org plan (REQ-765, 0154); never written by code. */
  runtime_limits: ColumnType<unknown, never, never>;
  /** A child run's parent and the call_workflow step that started it (REQ-285); null otherwise. */
  parent_run_id: Defaulted<string | null>;
  parent_step_seq: Defaulted<number | null>;
  /** Calls from the top run down: 0 for a run nobody called, at most 3. */
  call_depth: Defaulted<number>;
}

export interface StepsTable {
  id: Generated<string>;
  run_id: string;
  step_seq: number;
  node_id: string;
  node_type: string;
  status: StepStatusColumn;
  attempt: Defaulted<number>;
  next_attempt_at: Timestamp | null;
  resolved_input: ColumnType<unknown, string | null, string | null>;
  output: ColumnType<unknown, string | null, string | null>;
  error: ColumnType<unknown, string | null, string | null>;
  attempts: ColumnType<unknown, string | null, string | null>;
  tokens_prompt: number | null;
  tokens_completion: number | null;
  idempotency_key: string | null;
  resume_at: Timestamp | null;
  started_at: Defaulted<Date>;
  finished_at: Timestamp | null;
  duration_ms: number | null;
  carried_from_run_id: Defaulted<string | null>;
  carried_from_step_seq: Defaulted<number | null>;
  carried_send: Defaulted<boolean>;
  approval_message: Defaulted<string | null>;
  dispatch_state: Defaulted<'pending' | 'unknown' | 'no_effect' | null>;
  workspace_id: Defaulted<string>;
}

export interface ApprovalsTable {
  id: string;
  run_id: string;
  node_id: string;
  step_seq: number;
  message: string;
  status: Defaulted<ApprovalStatusColumn>;
  decided_by: string | null;
  decided_at: Timestamp | null;
  created_at: CreatedAt;
  workspace_id: Defaulted<string>;
  /** How the decision was made (REQ-214); null while pending and on v1 rows. */
  decided_via: Defaulted<DecidedViaColumn | null>;
  decided_by_user_id: Defaulted<string | null>;
  /** The role the person held on the run's workflow when they decided. */
  decided_role: Defaulted<WorkspaceRoleColumn | null>;
  comment: Defaulted<string | null>;
}

export type DecidedViaColumn = 'demo_token' | 'api_key' | 'session' | 'slack' | 'teams';

export type WaitpointStatusColumn = 'pending' | 'received' | 'timed_out' | 'closed';

/** A wait_event step's waitpoint (REQ-284); settled once, by a conditional UPDATE from pending. */
export interface WaitpointsTable {
  id: string;
  run_id: string;
  workspace_id: string;
  node_id: string;
  step_seq: number;
  event_name: string;
  match_key: string;
  status: Defaulted<WaitpointStatusColumn>;
  payload: ColumnType<unknown, string | null | undefined, string | null>;
  deadline_at: Timestamp;
  settled_at: Defaulted<Date | null>;
  created_at: CreatedAt;
  /** `child_run` for a call_workflow step (REQ-285); event deliveries match `event` rows only. */
  kind: Defaulted<'event' | 'child_run'>;
  /** A child_run row's `{workflow_id, input}`; null on an event row. */
  request: ColumnType<unknown, string | null | undefined, string | null>;
}

export interface JobsTable {
  run_id: string;
  state: JobStateColumn;
  run_at: Defaulted<Date>;
  lease_owner: string | null;
  lease_expires_at: Timestamp | null;
  lease_version: ColumnType<string, never, number | bigint | string>;
  claims: Defaulted<number>;
  last_error: string | null;
  updated_at: Defaulted<Date>;
  /** Priority credit in ms (REQ-265): run_at is this much earlier than when the job is due. */
  priority_ms: Defaulted<number>;
  workspace_id: Defaulted<string>;
  /** The run's concurrency key (REQ-264); null unless RELAY_CONCURRENCY_KEYS set one. */
  concurrency_key: ColumnType<string | null, string | null | undefined, never>;
  /** How many of the key's jobs may hold a lease at once; null exactly when the key is. */
  concurrency_limit: ColumnType<number | null, number | null | undefined, never>;
  /** The run's throttle key (REQ-266); null unless set, and cleared when the claim admits it. */
  throttle_key: ColumnType<string | null, string | null | undefined, never>;
  /** How many of the key's runs may start per window; null exactly when the key is. */
  throttle_limit: ColumnType<number | null, number | null | undefined, never>;
  /** The window, in ms; null exactly when the key is. */
  throttle_period_ms: ColumnType<number | null, number | null | undefined, never>;
  /** Set while an intake hold keeps this never-started run's job parked (REQ-385). */
  intake_held_at: Timestamp | null;
  /** When a hold let the job go; the queue TTL restarts from it (REQ-385). */
  intake_released_at: Timestamp | null;
  /** The workspace's org, filled on insert by a trigger (REQ-741); the fair claim groups by it. */
  org_id: ColumnType<string, never, never>;
}

/** When the fair claim last served each org (REQ-742); only the worker's fair claim writes it. */
export interface OrgClaimMarksTable {
  org_id: string;
  served_at: Timestamp;
}

/** Runs admitted per open throttle window (REQ-266); only the keyed claim writes it. */
export interface ThrottleBucketsTable {
  workspace_id: string;
  throttle_key: string;
  period_ms: number;
  window_start: Date;
  window_end: Date;
  starts: number;
}

/** An intake hold on one workflow (REQ-385): its never-started runs wait parked. */
export interface WorkflowIntakeHoldsTable {
  workspace_id: string;
  workflow_id: string;
  held_at: Defaulted<Date>;
  held_by: string;
  reason: string | null;
}

export interface OrganizationsTable {
  id: string;
  name: string;
  /** Install-wide; generated when an insert names none (REQ-730). */
  slug: Defaulted<string>;
  personal: Defaulted<boolean>;
  created_at: CreatedAt;
}

export interface WorkspacesTable {
  id: string;
  org_id: string;
  name: string;
  /** Unique within the org; generated when an insert names none (REQ-730). */
  slug: Defaulted<string>;
  archived_at: Timestamp | null;
  created_at: CreatedAt;
}

export interface ProjectsTable {
  id: string;
  workspace_id: string;
  name: string;
  /** Null at the root (REQ-451); same workspace, at most five deep, never a loop. */
  parent_id: string | null;
  is_default: Defaulted<boolean>;
  created_at: CreatedAt;
}

export interface UsersTable {
  id: string;
  email: string;
  display_name: string | null;
  created_at: CreatedAt;
  disabled_at: Timestamp | null;
  /** When the email was proved (REQ-721, D-2132); null until a sign-up verifies it. */
  email_verified_at: Defaulted<Date | null>;
  /** The api role can't update users; only relay_touch_workspace writes this (REQ-731). */
  last_workspace_id: Generated<string | null>;
}

export interface OrgMembershipsTable {
  user_id: string;
  org_id: string;
  role: 'owner' | 'admin' | 'member';
  created_at: CreatedAt;
}

export interface ApiKeysTable {
  id: string;
  workspace_id: string;
  name: string;
  prefix: string;
  secret_sha256: Buffer;
  scopes: string[];
  created_by_user_id: string | null;
  created_at: CreatedAt;
  expires_at: Timestamp | null;
  revoked_at: Timestamp | null;
  last_used_at: Timestamp | null;
  /** The tenant whose runs the key starts (REQ-384); null for an untenanted key. */
  tenant: Generated<string | null>;
}

export interface UserCredentialsTable {
  user_id: string;
  password_hash: string;
  /** The raw secret, or null when it is sealed (REQ-276) or TOTP is off (D-2130). */
  totp_secret: Buffer | null;
  totp_sealed: Buffer | null;
  totp_kek_id: string | null;
  totp_last_step: ColumnType<string, number | string | undefined, number | string>;
  created_at: CreatedAt;
  updated_at: Defaulted<Date>;
}

/** A TOTP set-up waiting for its first code (REQ-725, D-2130). */
export interface TotpEnrolmentsTable {
  user_id: string;
  totp_secret: Buffer | null;
  totp_sealed: Buffer | null;
  totp_kek_id: string | null;
  created_at: CreatedAt;
  expires_at: Date;
}

export type SessionMethodColumn = 'local' | 'oidc';

export interface SessionsTable {
  id: string;
  token_sha256: Buffer;
  user_id: string;
  method: SessionMethodColumn;
  created_at: CreatedAt;
  last_seen_at: Defaulted<Date>;
  expires_at: Timestamp;
  user_agent: string | null;
  verified_email: Defaulted<string | null>;
}

export type AccountTokenPurposeColumn = 'verify_email' | 'reset_password' | 'invite';

/** Single-use verify, reset and invite tokens (REQ-721/723/732); only the SHA-256 is stored. */
export interface AccountTokensTable {
  id: string;
  purpose: AccountTokenPurposeColumn;
  token_sha256: Buffer;
  subject: string;
  email: string;
  created_at: CreatedAt;
  expires_at: Timestamp;
  used_at: ColumnType<Date | null, Date | string | null | undefined, Date | string | null>;
}

export type EmailOutboxTemplateColumn =
  'verify_email' | 'reset_password' | 'invite' | 'data_export';
export type EmailOutboxStatusColumn = 'pending' | 'sent' | 'failed';

/** Account email waiting to go or gone (REQ-728); a settled row keeps no body. */
export interface EmailOutboxTable {
  id: string;
  template: EmailOutboxTemplateColumn;
  to_address: string;
  subject: string | null;
  body_text: string | null;
  body_html: string | null;
  status: Defaulted<EmailOutboxStatusColumn>;
  attempts: Defaulted<number>;
  next_attempt_at: Defaulted<Date>;
  lease_owner: string | null;
  lease_expires_at: Date | null;
  provider_message_id: string | null;
  last_error: string | null;
  created_at: CreatedAt;
  settled_at: Date | null;
}

/** Which terms version a person accepted, and when (REQ-727); rows are only added. */
export interface TermsAcceptancesTable {
  user_id: string;
  terms_version: string;
  context: 'signup' | 'reaccept';
  accepted_at: CreatedAt;
}

/** A user's link to an OpenID Connect account: the provider's issuer and `sub` (REQ-211). */
export interface UserIdentitiesTable {
  issuer: string;
  subject: string;
  user_id: string;
  created_at: CreatedAt;
  /** The provider's verified email at linking, shown on the account page (D-2132). */
  email: Defaulted<string | null>;
}

export type WorkspaceRoleColumn = 'owner' | 'admin' | 'editor' | 'approver' | 'viewer';
export type GrantRoleColumn = 'editor' | 'approver';
/** The most a project grant lets a member do inside the project (REQ-451, D-1183). */
export type ProjectCapColumn = 'editor' | 'approver' | 'viewer';

/** A user's one role in a workspace (REQ-213). */
export interface WorkspaceMembershipsTable {
  workspace_id: string;
  user_id: string;
  role: WorkspaceRoleColumn;
  created_at: CreatedAt;
  updated_at: Defaulted<Date>;
}

export interface WorkspaceInvitesTable {
  workspace_id: string;
  id: string;
  email: string;
  role: WorkspaceRoleColumn;
  token_sha256: Buffer;
  expires_at: Timestamp;
}

/** A member raised to editor or approver on one workflow (REQ-213). */
export interface WorkflowGrantsTable {
  workspace_id: string;
  workflow_id: string;
  user_id: string;
  role: GrantRoleColumn;
  created_at: CreatedAt;
}

export interface ProjectGrantsTable {
  workspace_id: string;
  project_id: string;
  user_id: string;
  role: ProjectCapColumn;
  created_by: string;
  created_at: CreatedAt;
}

/** A workspace's data key, stored only wrapped by the KEK `kek_id` names (REQ-223). */
export interface WorkspaceKeysTable {
  workspace_id: string;
  kek_id: string;
  wrapped_key: Buffer;
  created_at: CreatedAt;
  rewrapped_at: Timestamp | null;
  /** Set once the key is destroyed (REQ-763); the wrap is then empty. Only the owner sets it. */
  shredded_at: ColumnType<Date | null, never, Date>;
}

export type SecretStatusColumn = 'active' | 'revoked';

/** One version of a secret, sealed under its workspace's data key (REQ-223). */
export interface SecretsTable {
  workspace_id: string;
  name: string;
  version: number;
  ciphertext: Buffer;
  status: Defaulted<SecretStatusColumn>;
  created_at: CreatedAt;
  revoked_at: Timestamp | null;
}

export type ConnectionTypeColumn =
  | 'bearer'
  | 'api_key'
  | 'basic'
  | 'hmac'
  | 'oauth2_client_credentials'
  | 'oauth2_authorization_code'
  | 'mcp';
export type ConnectionStatusColumn = 'unchecked' | 'ok' | 'failing' | 'disabled';

/** A connection's current state (REQ-460); its versions hold settings and credentials. */
export interface ConnectionsTable {
  workspace_id: string;
  name: string;
  type: ConnectionTypeColumn;
  status: Defaulted<ConnectionStatusColumn>;
  current_version: number;
  last_checked_at: Timestamp | null;
  last_error: string | null;
  created_at: CreatedAt;
  updated_at: ColumnType<Date, Date | string | undefined, Date | string>;
}

export type ConnectionIdempotencyColumn = 'honoured' | 'not_honoured' | 'unknown';

/** One version of a connection; `ciphertext` is set only where `secrets_from = version`. */

export interface ConnectionVersionsTable {
  workspace_id: string;
  name: string;
  version: number;
  type: ConnectionTypeColumn;
  config: ColumnType<Record<string, string>, string, never>;
  allowed_origins: ColumnType<string[], string[], never>;
  secrets_from: number;
  ciphertext: ColumnType<Buffer | null, Buffer | null, never>;
  /** What the target does with a repeated Idempotency-Key, as declared (REQ-480). */
  idempotency: ColumnType<
    ConnectionIdempotencyColumn,
    ConnectionIdempotencyColumn | undefined,
    never
  >;
  sealed: ColumnType<boolean, never, never>;
  borrows_sealed: ColumnType<boolean, never, never>;
  created_at: CreatedAt;
}

/** One cached OAuth2 access token per connection version, with its refresh lease (REQ-466). */
export interface ConnectionTokensTable {
  workspace_id: string;
  name: string;
  version: number;
  ciphertext: Buffer | null;
  expires_at: Timestamp | null;
  refresh_at: Timestamp | null;
  lease_owner: string | null;
  lease_expires_at: Timestamp | null;
  updated_at: ColumnType<Date, Date | string | undefined, Date | string>;
}

/** One person's OAuth2 consent for a connection (REQ-466 part two, D-1345). */
export interface ConnectionGrantsTable {
  workspace_id: string;
  name: string;
  client_id: string;
  token_url: string;
  granted_version: number;
  granted_by: string | null;
  granted_at: ColumnType<Date, Date | string | undefined, Date | string>;
  status: 'granted' | 'revoked';
  revoked_reason: 'disconnected' | 'invalid_grant' | 'expired' | null;
  revoked_at: Timestamp | null;
  access_ciphertext: Buffer | null;
  refresh_ciphertext: Buffer | null;
  expires_at: Timestamp | null;
  refresh_at: Timestamp | null;
  lease_owner: string | null;
  lease_expires_at: Timestamp | null;
  updated_at: ColumnType<Date, Date | string | undefined, Date | string>;
}

/** A versioned model price (REQ-281): rows are never changed, a new price is a new row. */
export interface AiPricesTable {
  id: ColumnType<string, never, never>;
  model: string;
  effective_from: ColumnType<Date, Date | string, never>;
  input_per_million_micros: ColumnType<string, number | bigint | string, never>;
  output_per_million_micros: ColumnType<string, number | bigint | string, never>;
  source: string;
}

/** One model call an AI step made, with what it cost (REQ-281). Append-only. */
export interface AiCostLedgerTable {
  workspace_id: string;
  workflow_id: string;
  run_id: string;
  step_seq: number;
  attempt: number;
  call_no: number;
  node_id: string;
  model_requested: string;
  model_returned: string;
  prompt_tokens: number;
  completion_tokens: number;
  cost_micros: ColumnType<string | null, number | bigint | string | null, never>;
  cost_source: 'provider' | 'price_table' | 'unpriced';
  price_id: ColumnType<string | null, number | bigint | string | null, never>;
  /** Answered from the gateway's exact-match cache (REQ-422). */
  cache_hit: ColumnType<boolean, boolean | undefined, never>;
  /** A worker's run call, or a live simulation's call booked by the api (REQ-338). */
  origin: ColumnType<'run' | 'simulation', 'run' | 'simulation' | undefined, never>;
  /** A multi-mode tenant call on the operator's model key, which the org's plan granted (REQ-754). */
  operator_key: ColumnType<boolean, boolean | undefined, never>;
  created_at: ColumnType<Date, never, never>;
}

/** A multi-mode call on the operator's key outside a run step (REQ-754 part two). Append-only. */
export interface AiOperatorUsageTable {
  id: ColumnType<string, never, never>;
  workspace_id: string;
  origin: 'eval' | 'embedding' | 'compile';
  ref: string;
  model: string;
  prompt_tokens: number;
  completion_tokens: number;
  cost_micros: ColumnType<string | null, number | bigint | string | null, never>;
  created_at: ColumnType<Date, never, never>;
}

/** A workspace's AI budget in micro-dollars (REQ-417): per month, or a cap per run. */
export interface AiBudgetsTable {
  workspace_id: string;
  scope: 'workspace' | 'workflow' | 'run';
  workflow_id: ColumnType<string, string | undefined, never>;
  limit_micros: ColumnType<string, string | bigint, string | bigint>;
  updated_at: ColumnType<Date, Date | string | undefined, Date | string>;
  updated_by: string | null;
}

/** One version of an eval suite (REQ-283); versions are append-only. */
export interface EvalSuitesTable {
  workspace_id: string;
  name: string;
  version: number;
  prompt: string;
  output_schema: ColumnType<unknown, string, never>;
  model: string | null;
  cases: ColumnType<unknown, string, never>;
  case_count: ColumnType<number, never, never>;
  created_by: string | null;
  created_at: ColumnType<Date, Date | string | undefined, never>;
}

/** A knowledge base for the retrieval step (REQ-475); exists only on a pgvector server. */
export interface KnowledgeBasesTable {
  workspace_id: string;
  name: string;
  embedding_model: string;
  created_by: string | null;
  created_at: ColumnType<Date, Date | string | undefined, never>;
}

/** One document of a knowledge base (REQ-475). */
export interface KbDocumentsTable {
  id: Generated<string>;
  workspace_id: string;
  kb_name: string;
  title: string;
  source: string | null;
  bytes: number;
  chunk_count: number;
  created_by: string | null;
  created_at: ColumnType<Date, Date | string | undefined, never>;
}

/** A document's chunk and its embedding, written as pgvector's text form '[x,y,…]' (REQ-475). */
export interface KbChunksTable {
  workspace_id: string;
  kb_name: string;
  document_id: string;
  seq: number;
  text: string;
  embedding: ColumnType<string, string, never>;
}

/** An eval run of one suite version (REQ-283 part two). */
export interface EvalRunsTable {
  id: string;
  workspace_id: string;
  suite_name: string;
  suite_version: number;
  model: string | null;
  state: ColumnType<EvalRunState, EvalRunState | undefined, EvalRunState>;
  cases_total: number;
  error_code: ColumnType<string | null, string | null | undefined, string | null>;
  error_message: ColumnType<string | null, string | null | undefined, string | null>;
  lease_owner: ColumnType<string | null, string | null | undefined, string | null>;
  lease_expires_at: ColumnType<Date | null, Date | string | null | undefined, Date | string | null>;
  created_by: string | null;
  created_at: ColumnType<Date, Date | string | undefined, never>;
  started_at: ColumnType<Date | null, Date | string | null | undefined, Date | string | null>;
  finished_at: ColumnType<Date | null, Date | string | null | undefined, Date | string | null>;
  /** The occurrence a scheduled run fired for (REQ-500); null for a run started by hand. */
  scheduled_for: ColumnType<Date | null, Date | string | null | undefined, never>;
  /** The gateway route the run calls instead of a model (REQ-500 part three); null for none. */
  route: ColumnType<string | null, string | null | undefined, never>;
  /** The route version it calls: picked at start, or pinned on the first answer. */
  route_version: ColumnType<number | null, number | null | undefined, number>;
}

/** A suite's cron schedule (REQ-500 part two, migration 0098). */
export interface EvalSchedulesTable {
  workspace_id: string;
  suite_name: string;
  cron: string;
  timezone: string;
  next_fire_at: ColumnType<Date | null, Date | string | null | undefined, Date | string | null>;
  paused_at: ColumnType<Date | null, Date | string | null | undefined, Date | string | null>;
  last_fired_at: ColumnType<Date | null, Date | string | null | undefined, Date | string | null>;
  last_run_id: ColumnType<string | null, string | null | undefined, string | null>;
  created_by: ColumnType<string | null, string | null | undefined, never>;
  created_at: ColumnType<Date, Date | string | undefined, never>;
  updated_at: ColumnType<Date, Date | string | undefined, Date | string>;
}

export type EvalRunState = 'queued' | 'running' | 'succeeded' | 'failed' | 'cancelled';

/** One case's result in an eval run; inserted once, never changed. */
export interface EvalResultsTable {
  run_id: string;
  workspace_id: string;
  case_index: number;
  case_id: string;
  outcome: 'pass' | 'fail' | 'error';
  output: ColumnType<unknown, string | null, never>;
  mismatched: ColumnType<string[], string[] | undefined, never>;
  error_code: string | null;
  model_returned: string | null;
  prompt_tokens: ColumnType<number, number | undefined, never>;
  completion_tokens: ColumnType<number, number | undefined, never>;
  cost_micros: ColumnType<string | null, string | bigint | null, never>;
  latency_ms: number | null;
  created_at: ColumnType<Date, Date | string | undefined, never>;
}

/** The UTC days rolled up for spend anomaly sweeps, and whether one judged them (REQ-598). */
export interface AiSpendAnomalyDaysTable {
  workspace_id: string;
  day: ColumnType<string, string, never>;
  rolled_at: Generated<Date>;
  judged_at: Date | null;
  flags: number | null;
}

/** A workspace's AI spend per UTC day and workflow or model (REQ-598). */
export interface AiSpendDailyTable {
  workspace_id: string;
  day: ColumnType<string, string, never>;
  subject_kind: 'workflow' | 'model';
  subject: string;
  cost_micros: ColumnType<string, string, never>;
  runs: number;
  calls: number;
  tokens: ColumnType<string, string, never>;
  later_calls: number;
  fallback_calls: number;
  newest_price_id: ColumnType<string | null, string | null, never>;
  top_model: string;
}

/** A day's AI spend that sat far above its trailing median (REQ-598). */
export interface AiSpendAnomaliesTable {
  id: string;
  seq: ColumnType<string, never, never>;
  workspace_id: string;
  subject_kind: 'workflow' | 'model';
  subject: string;
  day: ColumnType<string, string, never>;
  metric: 'daily_spend' | 'cost_per_run';
  value_micros: ColumnType<string, string | bigint, never>;
  median_micros: ColumnType<string, string | bigint, never>;
  score: ColumnType<string, string | number, never>;
  driver: string;
  factors: ColumnType<Partial<Record<string, number>>, string, never>;
  created_at: ColumnType<Date, Date | string | undefined, never>;
  acknowledged_at: ColumnType<Date | null, never, Date | string | null>;
  acknowledged_by: ColumnType<string | null, never, string | null>;
}

/** An ai node whose repaired and schema-failed share rose on one UTC day (REQ-376 part two). */
export interface AiHealthDriftsTable {
  id: string;
  seq: ColumnType<string, never, never>;
  workspace_id: string;
  workflow_id: string;
  node_id: string;
  day: ColumnType<string, string, never>;
  steps: number;
  troubled: number;
  baseline_steps: number;
  baseline_troubled: number;
  created_at: ColumnType<Date, Date | string | undefined, never>;
}

/** A UTC day the drift sweep has judged, per workspace (REQ-376 part two). */
export interface AiHealthDriftDaysTable {
  workspace_id: string;
  day: ColumnType<string, string, never>;
  judged_at: ColumnType<Date, Date | string | undefined, never>;
  flags: number;
}

/** One ai node's ended steps on runs created on one UTC day (#778, D-1886). */
export interface AiHealthDailyTable {
  workspace_id: string;
  day: ColumnType<string, string, never>;
  workflow_id: string;
  node_id: string;
  steps: number;
  troubled: number;
}

/** Succeeded ai steps per declared enum value of an output field, on one UTC day (D-1930). */
export interface AiEnumDailyTable {
  workspace_id: string;
  day: ColumnType<string, string, never>;
  workflow_id: string;
  node_id: string;
  field: string;
  value: string;
  count: number;
}

/** A UTC day whose enum answers the drift sweep has rolled up (D-1930). */
export interface AiEnumDailyDaysTable {
  workspace_id: string;
  day: ColumnType<string, string, never>;
  rolled_at: ColumnType<Date, Date | string | undefined, never>;
}

/** An enum value whose share of one day jumped well above its week (D-1930). */
export interface AiEnumDriftsTable {
  id: string;
  seq: ColumnType<string, never, never>;
  workspace_id: string;
  workflow_id: string;
  node_id: string;
  day: ColumnType<string, string, never>;
  field: string;
  value: string;
  count: number;
  total: number;
  baseline_count: number;
  baseline_total: number;
  created_at: ColumnType<Date, Date | string | undefined, never>;
}

/** A UTC day the drift sweep has rolled up (#778, D-1886). */
export interface AiHealthDailyDaysTable {
  workspace_id: string;
  day: ColumnType<string, string, never>;
  rolled_at: ColumnType<Date, Date | string | undefined, never>;
}

/** One workspace's AI spend insights for one UTC week, Monday to Sunday (REQ-599). */
export interface AiInsightDigestsTable {
  id: string;
  seq: ColumnType<string, never, never>;
  workspace_id: string;
  week_from: ColumnType<string, string, never>;
  week_to: ColumnType<string, string, never>;
  insights: ColumnType<unknown, string, never>;
  created_at: ColumnType<Date, Date | string | undefined, never>;
}

/** What an ai step attempt may still spend, held against its budgets until it commits (REQ-417). */
export interface AiBudgetHoldsTable {
  run_id: string;
  step_seq: number;
  attempt: number;
  workspace_id: string;
  workflow_id: string;
  hold_micros: ColumnType<string, string | bigint, string | bigint>;
  expires_at: ColumnType<Date, Date | string, Date | string>;
  created_at: ColumnType<Date, never, never>;
  /** Checked against the org plan's AI spend limit, so it counts there (REQ-752, 0182). */
  plan_hold: ColumnType<boolean, boolean | undefined, boolean>;
}

/** A workspace's gateway run key, sealed, with its mint lease (REQ-416 part two). */
export interface AiRunKeysTable {
  workspace_id: string;
  key_id: string | null;
  ciphertext: Buffer | null;
  generation: Defaulted<number>;
  minted_at: Date | null;
  lease_owner: string | null;
  lease_expires_at: Date | null;
}

/** The Relay user a Slack user acts as in a workspace (REQ-461). */
export interface SlackUserLinksTable {
  workspace_id: string;
  slack_team_id: string;
  slack_user_id: string;
  user_id: string;
  linked_at: Defaulted<Date>;
}

/** A conversation the Teams bot is installed in (REQ-462); kept, marked removed, after removal. */
export interface TeamsConversationsTable {
  workspace_id: string;
  tenant_id: string;
  conversation_id: string;
  conversation_type: 'channel' | 'groupChat' | 'personal';
  service_url: string;
  name: string;
  installed_at: Defaulted<Date>;
  removed_at: Date | null;
  updated_at: Defaulted<Date>;
}

/** The Relay user a Teams user (Entra tenant and object id) acts as in a workspace (REQ-462). */
export interface TeamsUserLinksTable {
  workspace_id: string;
  tenant_id: string;
  aad_object_id: string;
  user_id: string;
  linked_at: Defaulted<Date>;
}

/** A one-time code offered to an unlinked Teams user; only its SHA-256 is kept (REQ-462). */
export interface TeamsLinkCodesTable {
  code_hash: Buffer;
  workspace_id: string;
  tenant_id: string;
  aad_object_id: string;
  user_name: string;
  expires_at: Timestamp;
  used_at: Defaulted<Date | null>;
  created_at: Defaulted<Date>;
}

/** A hosted-trial visitor (REQ-486): only the token's SHA-256 and the address's are kept. */
export interface DemoVisitorsTable {
  id: string;
  workspace_id: string;
  token_hash: Buffer;
  address_hash: Buffer;
  created_at: CreatedAt;
  expires_at: Timestamp;
}

/** A run a hosted-trial visitor started; the only runs that visitor can read or decide (REQ-486). */
export interface DemoRunsTable {
  run_id: string;
  workspace_id: string;
  visitor_id: string;
  created_at: CreatedAt;
}

/** A one-time code offered to an unlinked Slack user; only its SHA-256 is kept (REQ-461). */
export interface SlackLinkCodesTable {
  code_hash: Buffer;
  workspace_id: string;
  slack_team_id: string;
  slack_user_id: string;
  slack_user_name: string;
  slack_team_domain: string;
  expires_at: Timestamp;
  used_at: Defaulted<Date | null>;
  created_at: Defaulted<Date>;
}

/** A manual trigger's Idempotency-Key and the run it started (REQ-229). */
export interface TriggerIdempotencyKeysTable {
  workspace_id: string;
  workflow_id: string;
  idempotency_key: string;
  request_sha256: Buffer;
  run_id: string;
  /** Reset when an expired key is claimed again, so it is updatable, unlike most created_at. */
  created_at: ColumnType<Date, Date | string | undefined, Date | string>;
}

export type AuditActorTypeColumn = 'user' | 'api_key' | 'demo_token' | 'system';
export type AuditChannelColumn = 'console' | 'api' | 'cli' | 'scheduler' | 'system';
export type AuditAreaColumn =
  | 'auth'
  | 'members'
  | 'api_keys'
  | 'workflows'
  | 'secrets'
  | 'webhooks'
  | 'schedules'
  | 'runs'
  | 'approvals'
  | 'data'
  | 'platform';
export type AuditOutcomeColumn = 'success' | 'failure' | 'denied';

/** Append-only (REQ-215): nothing updates or deletes a row; retention drops partitions. */
export interface AuditEventsTable {
  id: Generated<string>;
  occurred_at: Defaulted<Date>;
  /** xid8, read as text: the sealer compares it, never does arithmetic on it. */
  tx_id: Generated<string>;
  workspace_id: string;
  actor_type: AuditActorTypeColumn;
  actor_id: string | null;
  channel: AuditChannelColumn;
  area: AuditAreaColumn;
  action: string;
  target_type: string | null;
  target_id: string | null;
  outcome: AuditOutcomeColumn;
  summary: ColumnType<unknown, string | undefined, never>;
  request_id: string | null;
  trace_id: string | null;
  /** The workspace's org, filled on insert by a trigger (REQ-767). */
  org_id: ColumnType<string, never, never>;
}

export interface AuditSealsTable {
  workspace_id: string;
  seq: ColumnType<string, number | string, never>;
  tx_from: string;
  tx_to: string;
  event_count: number;
  first_id: ColumnType<string, number | string, never>;
  last_id: ColumnType<string, number | string, never>;
  prev_hash: Buffer | null;
  hash: Buffer;
  sealed_at: Defaulted<Date>;
}

/** A published definition, frozen: the database refuses any UPDATE (REQ-220). */
export interface WorkflowVersionsTable {
  workspace_id: string;
  workflow_id: string;
  version: number;
  definition: Json;
  created_at: CreatedAt;
  /** The commit a Git deploy published this version from (REQ-506); null otherwise. */
  git_commit: string | null;
  /** The pull request that merged that commit, when the deploy named one. */
  git_pull_request: string | null;
}

/** Login attempts per account, by the SHA-256 of the lowercased email (REQ-216). */
export interface LoginThrottleTable {
  account_sha256: Buffer;
  window_started_at: Defaulted<Date>;
  attempts: Defaulted<number>;
  failures: Defaulted<number>;
  locked_until: Date | null;
  updated_at: Defaulted<Date>;
}

/** One row per scheduled workflow (REQ-233). */
export interface SchedulesTable {
  workspace_id: string;
  workflow_id: string;
  cron: string;
  timezone: Defaulted<string>;
  overlap: Defaulted<string>;
  catch_up: Defaulted<string>;
  next_fire_at: ColumnType<Date | null, Date | string | null, Date | string | null>;
  paused_at: ColumnType<Date | null, Date | string | null | undefined, Date | string | null>;
  last_fired_at: ColumnType<Date | null, Date | string | null | undefined, Date | string | null>;
  retry_after: ColumnType<Date | null, Date | string | null | undefined, Date | string | null>;
  created_at: ColumnType<Date, Date | string | undefined, Date | string>;
  updated_at: ColumnType<Date, Date | string | undefined, Date | string>;
}

/** Builder metadata keyed by node id (REQ-313); version 0 is the editor's copy. */
export interface WorkflowUiTable {
  workspace_id: string;
  workflow_id: string;
  version: Defaulted<number>;
  ui: Json;
  revision: ColumnType<string, string | number | undefined, string | number>;
  updated_by: ColumnType<string | null, string | null | undefined, string | null>;
  updated_at: ColumnType<Date, Date | string | undefined, Date | string>;
}

/** The builder's autosave copy of a workflow (REQ-314, D-534); only a commit makes it real. */
export interface WorkflowBuilderDraftsTable {
  workspace_id: string;
  workflow_id: string;
  definition: Json;
  ui: Json;
  revision: ColumnType<string, string | number | undefined, string | number>;
  base_sha256: string;
  updated_by: ColumnType<string | null, string | null | undefined, string | null>;
  updated_at: ColumnType<Date, Date | string | undefined, Date | string>;
}

/** Builder test data (REQ-334, D-535): trigger samples and pinned step outputs; never run. */
export interface WorkflowSamplesTable {
  workspace_id: string;
  workflow_id: string;
  id: string;
  kind: 'trigger' | 'pin';
  node_id: string | null;
  name: string;
  data: Json;
  contains_personal_data: Defaulted<boolean>;
  source_run_id: string | null;
  created_by: string | null;
  created_at: ColumnType<Date, Date | string | undefined, Date | string>;
  updated_at: ColumnType<Date, Date | string | undefined, Date | string>;
  expires_at: ColumnType<Date, Date | string, Date | string>;
}

/** Sample capture sessions (REQ-336): single-use, ten-minute URLs that write a trigger sample. */
export interface SampleCapturesTable {
  workspace_id: string;
  workflow_id: string;
  id: string;
  token_hash: Buffer;
  name: string;
  created_by: string | null;
  created_at: ColumnType<Date, Date | string | undefined, Date | string>;
  expires_at: ColumnType<Date, Date | string, Date | string>;
  used_at: ColumnType<Date | null, Date | string | null | undefined, Date | string | null>;
  sample_id: string | null;
}

/** Who has a workflow's builder open (REQ-330); a row older than 30 s counts as gone. */
export interface BuilderPresenceTable {
  workspace_id: string;
  workflow_id: string;
  principal: string;
  label: string;
  editing: Defaulted<boolean>;
  seen_at: ColumnType<Date, Date | string | undefined, Date | string>;
}

/** The builder's soft edit lock (REQ-330): one row per workflow, live until `expires_at`. */
export interface BuilderLocksTable {
  workspace_id: string;
  workflow_id: string;
  holder: string;
  holder_label: string;
  expires_at: ColumnType<Date, Date | string, Date | string>;
  taken_from: string | null;
  updated_at: ColumnType<Date, Date | string | undefined, Date | string>;
}

/** Review comments on steps (REQ-331): a root per thread and its replies. */
export interface WorkflowCommentsTable {
  workspace_id: string;
  workflow_id: string;
  id: string;
  node_id: string;
  thread_id: string | null;
  body: string;
  author: string;
  author_label: string;
  mention_user_ids: Defaulted<string[]>;
  created_at: ColumnType<Date, Date | string | undefined, Date | string>;
  resolved_at: Timestamp | null;
  resolved_by_label: string | null;
}

/** Saved workflow test cases (REQ-337): one `relay/tests/<workflowId>/<name>.json` each. */
export interface WorkflowTestCasesTable {
  workspace_id: string;
  workflow_id: string;
  name: string;
  body: Json;
  revision: Defaulted<number>;
  updated_by: string | null;
  created_at: ColumnType<Date, Date | string | undefined, Date | string>;
  updated_at: ColumnType<Date, Date | string | undefined, Date | string>;
}

/** One row per live worker process and what it declares (REQ-223b, D-313). */
export interface WorkerPresenceTable {
  owner: string;
  worker_version: string;
  features: Defaulted<string[]>;
  started_at: Defaulted<Timestamp>;
  seen_at: Defaulted<Timestamp>;
}

/** An outbound webhook endpoint (REQ-237); its signing secret is sealed, never stored in clear. */
export interface WebhookEndpointsTable {
  id: string;
  workspace_id: string;
  /** `standard`, `slack` or `teams` (REQ-440). */
  kind: Defaulted<string>;
  url: string;
  description: Defaulted<string>;
  event_types: string[];
  workflow_id: string | null;
  secret_version: Defaulted<number>;
  secret_ciphertext: Buffer;
  disabled_at: ColumnType<Date | null, Date | string | null | undefined, Date | string | null>;
  disabled_reason: ColumnType<string | null, string | null | undefined, string | null>;
  failing_since: ColumnType<Date | null, Date | string | null | undefined, Date | string | null>;
  created_by_user_id: ColumnType<string | null, string | null | undefined, string | null>;
  created_at: Defaulted<Date>;
  updated_at: Defaulted<Date>;
}

/** One delivery of one run event to one endpoint (REQ-237). */
export interface WebhookDeliveriesTable {
  id: string;
  workspace_id: string;
  endpoint_id: string;
  event_id: string;
  event_type: string;
  payload: ColumnType<unknown, string, string>;
  state: Defaulted<string>;
  attempts: Defaulted<number>;
  /** Times redelivered by hand (REQ-463); part of an email channel's idempotency key. */
  redeliveries: Defaulted<number>;
  next_attempt_at: Defaulted<Date>;
  lease_owner: ColumnType<string | null, string | null | undefined, string | null>;
  lease_expires_at: ColumnType<Date | null, Date | string | null | undefined, Date | string | null>;
  last_attempt_at: ColumnType<Date | null, Date | string | null | undefined, Date | string | null>;
  last_status: ColumnType<number | null, number | null | undefined, number | null>;
  last_error: ColumnType<string | null, string | null | undefined, string | null>;
  delivered_at: ColumnType<Date | null, Date | string | null | undefined, Date | string | null>;
  created_at: Defaulted<Date>;
}

/** One rate-limit bucket's fixed window (REQ-260); the id is hashed with its scope. */
export interface RateLimitBucketsTable {
  bucket_sha256: Buffer;
  scope: 'hook_ip' | 'hook_workflow' | 'api_key' | 'session' | 'org' | 'signup_ip' | 'signup_net';
  window_started_at: Defaulted<Date>;
  hits: Defaulted<number>;
  updated_at: Defaulted<Date>;
}

/** One bulk cancel or re-run (REQ-232, D-327). */
export interface BulkActionsTable {
  id: string;
  workspace_id: string;
  action: 'cancel' | 'rerun';
  filter: Json;
  version: 'original' | 'current' | null;
  status: Defaulted<'queued' | 'running' | 'done' | 'stopped'>;
  total: number;
  actor_type: 'user' | 'api_key' | 'demo_token' | 'system';
  actor_id: string | null;
  channel: 'console' | 'api' | 'cli' | 'scheduler' | 'system';
  request_id: string | null;
  trace_id: string | null;
  created_at: CreatedAt;
  finished_at: Timestamp | null;
}

/** One run a bulk action matched, and what happened to it (REQ-232). */
export interface BulkActionRunsTable {
  bulk_action_id: string;
  workspace_id: string;
  run_id: string;
  outcome: 'done' | 'skipped' | 'failed' | null;
  code: string | null;
  new_run_id: string | null;
  attempts: Defaulted<number>;
  retry_after: ColumnType<Date | null, Date | string | null | undefined, Date | string | null>;
  seq: number;
  done_at: Timestamp | null;
}

/** A workspace's run retention (REQ-267); no row, or a null, keeps every run. */
export interface WorkspaceRetentionTable {
  workspace_id: string;
  run_retention_days: number | null;
  updated_at: Defaulted<Date>;
}

/** A versioned approval policy for one gate node (REQ-287); rows are append-only. */
export interface ApprovalPoliciesTable {
  workspace_id: string;
  workflow_id: string;
  node_id: string;
  version: number;
  required_approvals: number;
  approver_user_ids: Defaulted<string[]>;
  created_by: string;
  created_at: Generated<Date>;
  form_schema: ColumnType<unknown, string | null | undefined, never>;
  expires_after_seconds: ColumnType<number | null, number | null | undefined, never>;
  escalate_after_seconds: ColumnType<number | null, number | null | undefined, never>;
  escalation_user_ids: ColumnType<string[], string[] | undefined, never>;
  remind_every_seconds: ColumnType<number | null, number | null | undefined, never>;
  assignee_input_path: ColumnType<string | null, string | null | undefined, never>;
}

/** An accepted security page warning (REQ-602); revoking sets the two revoked columns. */
export interface SecurityAcceptancesTable {
  id: string;
  workspace_id: string;
  code: string;
  subject: string;
  reason: string;
  review_at: Date | null;
  accepted_by: string;
  accepted_at: Generated<Date>;
  revoked_at: Date | null;
  revoked_by: string | null;
}

/** One reminder or escalation notice the api sent for a waiting gate (REQ-488 part two). */
export interface ApprovalNoticesTable {
  /** bigint identity, read as text. */
  id: ColumnType<string, never, never>;
  approval_id: string;
  workspace_id: string;
  kind: 'reminder' | 'escalated';
  number: number;
  sent_at: Generated<Date>;
}

/** One version of a node's retry policy (REQ-584); append-only like approval policies. */
/** The repository file that manages a workflow (REQ-504); one row per workflow. */
export interface WorkflowGitSourcesTable {
  workspace_id: string;
  workflow_id: string;
  repository: string;
  path: string;
  ref: string;
  commit_sha: string;
  updated_by: string;
  updated_at: Generated<Date>;
}

/** An example workflow loaded from a template (REQ-346); removal goes through relay_remove_example. */
export interface WorkflowExamplesTable {
  workspace_id: string;
  workflow_id: string;
  template_id: string;
  loaded_sha256: Buffer;
  loaded_at: Generated<Date>;
}

/** One name a tenant's runs send another secret for, on one workflow (REQ-384). */
export interface WorkflowSecretBindingsTable {
  workspace_id: string;
  workflow_id: string;
  tenant: string;
  name: string;
  bound_to: string;
  updated_by: string;
  updated_at: Generated<Date>;
}

/** A template a member saved from a workflow (REQ-345); never updated. */
export interface WorkspaceTemplatesTable {
  workspace_id: string;
  id: string;
  name: string;
  manifest: Json;
  manifest_sha256: string;
  source_workflow_id: string;
  created_by: string | null;
  created_at: Generated<Date>;
}

/** A draft review (REQ-591): bound to the draft's sha256; decided rows stay as history. */
export type WorkflowReviewStatus = 'requested' | 'approved' | 'changes_requested' | 'withdrawn';
export interface WorkflowReviewsTable {
  id: string;
  workspace_id: string;
  workflow_id: string;
  definition_sha256: string;
  status: ColumnType<WorkflowReviewStatus, WorkflowReviewStatus | undefined, WorkflowReviewStatus>;
  requested_by: string;
  requested_at: Generated<Date>;
  decided_by: string | null;
  decided_at: Date | null;
  note: string | null;
}

export interface PromptsTable {
  workspace_id: string;
  name: string;
  version: number;
  hash: string;
  body: string;
  created_by: string;
  created_at: Generated<Date>;
}

/** A comment on a draft review, optionally on one node (REQ-591). Never edited or deleted. */
export interface WorkflowReviewCommentsTable {
  id: string;
  workspace_id: string;
  review_id: string;
  node_id: string | null;
  author: string;
  body: string;
  created_at: CreatedAt;
}

export interface RetryPoliciesTable {
  workspace_id: string;
  workflow_id: string;
  node_id: string;
  version: number;
  max_attempts: number;
  base_ms: number;
  cap_ms: number;
  retry_on: string[];
  created_by: string;
  created_at: Generated<Date>;
}

/** One decider's form answers on a gate whose policy has a form (REQ-287 part two). */
export interface ApprovalAnswersTable {
  approval_id: string;
  workspace_id: string;
  author: string;
  decision: 'approved' | 'rejected';
  policy_version: number;
  answers: Json;
  answered_at: Generated<Date>;
}

/** One person's approve vote on a gate that needs more than one (REQ-287). */
export interface ApprovalVotesTable {
  approval_id: string;
  workspace_id: string;
  user_id: string;
  role: WorkspaceRoleColumn;
  comment: string | null;
  voted_at: Generated<Date>;
}

export interface ApprovalReceiptsTable {
  run_id: string;
  chain_index: number;
  approval_id: string;
  workspace_id: string;
  step_seq: number;
  decision: 'approved' | 'rejected';
  decided_by: string;
  decided_via: string | null;
  decided_at: Date;
  context_sha256: string;
  context_verified: boolean;
  prev_receipt_sha256: string | null;
  receipt_sha256: string;
}

interface WorkspaceSettingsTable {
  workspace_id: string;
  key: string;
  value: Json;
  version: number;
  changed_by: string;
  changed_at: Generated<Date>;
}

/** Org-level runtime settings (REQ-450); a JSON null value means cleared. */
interface OrgSettingsTable {
  org_id: string;
  key: string;
  value: Json;
  version: number;
  changed_by: string;
  changed_at: Generated<Date>;
}

/** An org's plan (REQ-750); limits holds only the keys the plan sets. */
/** An org's own OIDC provider (REQ-736); written only by owner's functions. */
interface OrgSsoTable {
  org_id: string;
  issuer: string;
  client_id: string;
  client_secret_sealed: Buffer;
  client_secret_kek: string;
  join_role: string;
  /** `amr`: ID tokens must show MFA; `idp`: the provider enforces it (REQ-736 part three). */
  mfa: Generated<string>;
  enforced: Generated<boolean>;
  updated_at: Generated<Date>;
  updated_by: string | null;
}

/** An email domain an org claims, verified by a DNS TXT record (REQ-736). */
interface OrgDomainsTable {
  org_id: string;
  domain: string;
  challenge: string;
  created_at: Generated<Date>;
  verified_at: Date | null;
}

interface OrgPlansTable {
  org_id: string;
  plan_key: string;
  limits: Json;
  /** The operator's per-org override (REQ-780); its keys win over `limits`. */
  limits_override: Generated<Json | null>;
  updated_at: Generated<Date>;
}

/** A suspended org (REQ-780); written only by relay_operator_suspend. */
interface OrgSuspensionsTable {
  org_id: string;
  suspended_at: Date;
  reason: string;
  suspended_by: string;
}

/** A support-access grant (REQ-781): the operator may read the org until expires_at. */
interface SupportGrantsTable {
  id: string;
  org_id: string;
  granted_by: string;
  created_at: Generated<Date>;
  expires_at: Date;
  revoked_at: Date | null;
  revoked_by: string | null;
}

/** An org's usage on one UTC day and meter (REQ-751); written only by relay_usage_rollup. */
interface OrgUsageDailyTable {
  org_id: string;
  day: Date;
  meter: 'runs' | 'steps' | 'ai_spend_micros' | 'ai_operator_spend_micros';
  value: string;
  closed: boolean;
  counted_at: Date;
}

/** An org's Stripe billing state (REQ-771); written only by relay_billing_apply. */
interface OrgBillingTable {
  org_id: string;
  stripe_customer_id: string | null;
  stripe_subscription_id: string | null;
  status: 'none' | 'active' | 'past_due' | 'canceled';
  past_due_since: Date | null;
  last_event_at: Date | null;
  updated_at: Generated<Date>;
}

/** An integration imported from an OpenAPI spec (REQ-493); points at its current version. */
export interface IntegrationsTable {
  workspace_id: string;
  name: string;
  current_version: number;
  created_at: CreatedAt;
  updated_at: ColumnType<Date, Date | string | undefined, Date | string>;
}

/** An integration's mark (REQ-511), as the api wrote it after its allowlist parse. */
export interface IntegrationMarksTable {
  workspace_id: string;
  name: string;
  light: string;
  dark: string | null;
  sha256: string;
  updated_at: ColumnType<Date, Date | string | undefined, Date | string>;
}

/** One import of an integration's spec; append-only. */
export interface IntegrationVersionsTable {
  workspace_id: string;
  name: string;
  version: number;
  openapi: string;
  title: string;
  api_version: string;
  servers: ColumnType<string[], string[], never>;
  spec_sha256: string;
  operation_count: number;
  skipped: ColumnType<unknown, string, never>;
  warnings: ColumnType<unknown, string, never>;
  /** Where the spec was fetched from, without query or fragment; null when sent inline. */
  source_url: ColumnType<string | null, string | null | undefined, never>;
  /** Security schemes mapped to connection types; null for a version imported before 0072. */
  auth_schemes: ColumnType<unknown, string | undefined, never>;
  created_at: CreatedAt;
}

/** One converted components.schemas entry of an integration version. */
export interface IntegrationDefsTable {
  workspace_id: string;
  name: string;
  version: number;
  def_name: string;
  schema: ColumnType<unknown, string, never>;
}

/** One imported operation of an integration version, in the spec's order (`seq`). */
export interface IntegrationOperationsTable {
  workspace_id: string;
  name: string;
  version: number;
  operation_id: string;
  seq: number;
  method: string;
  path: string;
  title: string;
  description: string | null;
  params_schema: ColumnType<unknown, string, never>;
  output_schema: ColumnType<unknown, string, never>;
  params_check: ColumnType<unknown, string, never>;
  output_check: ColumnType<unknown, string, never>;
  def_names: ColumnType<string[], string[], never>;
  tags: ColumnType<string[], string[] | undefined, never>;
  /** Alternatives by scheme name, or JSON null when no kept scheme can carry the auth. */
  security: ColumnType<unknown, string | undefined, never>;
}

export interface Database {
  workspace_settings: WorkspaceSettingsTable;
  approval_policies: ApprovalPoliciesTable;
  approval_votes: ApprovalVotesTable;
  approval_receipts: ApprovalReceiptsTable;
  approval_notices: ApprovalNoticesTable;
  security_acceptances: SecurityAcceptancesTable;
  approval_answers: ApprovalAnswersTable;
  retry_policies: RetryPoliciesTable;
  prompts: PromptsTable;
  workflow_git_sources: WorkflowGitSourcesTable;
  workflow_secret_bindings: WorkflowSecretBindingsTable;
  workflow_reviews: WorkflowReviewsTable;
  workflow_examples: WorkflowExamplesTable;
  workspace_templates: WorkspaceTemplatesTable;
  workflow_review_comments: WorkflowReviewCommentsTable;
  org_settings: OrgSettingsTable;
  org_plans: OrgPlansTable;
  org_sso: OrgSsoTable;
  org_domains: OrgDomainsTable;
  org_usage_daily: OrgUsageDailyTable;
  org_billing: OrgBillingTable;
  org_suspensions: OrgSuspensionsTable;
  support_grants: SupportGrantsTable;
  workflows: WorkflowsTable;
  runs: RunsTable;
  steps: StepsTable;
  approvals: ApprovalsTable;
  waitpoints: WaitpointsTable;
  jobs: JobsTable;
  org_claim_marks: OrgClaimMarksTable;
  throttle_buckets: ThrottleBucketsTable;
  workflow_intake_holds: WorkflowIntakeHoldsTable;
  organizations: OrganizationsTable;
  workspaces: WorkspacesTable;
  projects: ProjectsTable;
  users: UsersTable;
  org_memberships: OrgMembershipsTable;
  api_keys: ApiKeysTable;
  user_credentials: UserCredentialsTable;
  totp_enrolments: TotpEnrolmentsTable;
  sessions: SessionsTable;
  account_tokens: AccountTokensTable;
  email_outbox: EmailOutboxTable;
  terms_acceptances: TermsAcceptancesTable;
  user_identities: UserIdentitiesTable;
  workspace_memberships: WorkspaceMembershipsTable;
  workspace_invites: WorkspaceInvitesTable;
  workspace_keys: WorkspaceKeysTable;
  secrets: SecretsTable;
  connections: ConnectionsTable;
  connection_versions: ConnectionVersionsTable;
  connection_tokens: ConnectionTokensTable;
  connection_grants: ConnectionGrantsTable;
  ai_prices: AiPricesTable;
  ai_cost_ledger: AiCostLedgerTable;
  ai_operator_usage: AiOperatorUsageTable;
  ai_budgets: AiBudgetsTable;
  ai_spend_anomalies: AiSpendAnomaliesTable;
  ai_insight_digests: AiInsightDigestsTable;
  ai_spend_anomaly_days: AiSpendAnomalyDaysTable;
  ai_spend_daily: AiSpendDailyTable;
  ai_health_drifts: AiHealthDriftsTable;
  ai_health_drift_days: AiHealthDriftDaysTable;
  ai_health_daily: AiHealthDailyTable;
  ai_health_daily_days: AiHealthDailyDaysTable;
  ai_enum_daily: AiEnumDailyTable;
  ai_enum_daily_days: AiEnumDailyDaysTable;
  ai_enum_drifts: AiEnumDriftsTable;
  ai_budget_holds: AiBudgetHoldsTable;
  eval_suites: EvalSuitesTable;
  knowledge_bases: KnowledgeBasesTable;
  kb_documents: KbDocumentsTable;
  kb_chunks: KbChunksTable;
  eval_runs: EvalRunsTable;
  eval_results: EvalResultsTable;
  eval_schedules: EvalSchedulesTable;
  ai_run_keys: AiRunKeysTable;
  slack_user_links: SlackUserLinksTable;
  slack_link_codes: SlackLinkCodesTable;
  teams_user_links: TeamsUserLinksTable;
  teams_link_codes: TeamsLinkCodesTable;
  teams_conversations: TeamsConversationsTable;
  demo_visitors: DemoVisitorsTable;
  demo_runs: DemoRunsTable;
  integrations: IntegrationsTable;
  integration_marks: IntegrationMarksTable;
  integration_versions: IntegrationVersionsTable;
  integration_defs: IntegrationDefsTable;
  integration_operations: IntegrationOperationsTable;
  workflow_grants: WorkflowGrantsTable;
  project_grants: ProjectGrantsTable;
  trigger_idempotency_keys: TriggerIdempotencyKeysTable;
  audit_events: AuditEventsTable;
  audit_seals: AuditSealsTable;
  workflow_versions: WorkflowVersionsTable;
  login_throttle: LoginThrottleTable;
  worker_presence: WorkerPresenceTable;
  schedules: SchedulesTable;
  workflow_ui: WorkflowUiTable;
  workflow_builder_drafts: WorkflowBuilderDraftsTable;
  workflow_samples: WorkflowSamplesTable;
  sample_captures: SampleCapturesTable;
  builder_presence: BuilderPresenceTable;
  builder_locks: BuilderLocksTable;
  workflow_comments: WorkflowCommentsTable;
  workflow_test_cases: WorkflowTestCasesTable;
  rate_limit_buckets: RateLimitBucketsTable;
  bulk_actions: BulkActionsTable;
  bulk_action_runs: BulkActionRunsTable;
  workspace_retention: WorkspaceRetentionTable;
  webhook_endpoints: WebhookEndpointsTable;
  webhook_deliveries: WebhookDeliveriesTable;
}
