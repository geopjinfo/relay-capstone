import type { ApiErrorCode } from '@relay/contract';

/**
 * The one source of the error catalogue (SAD 13.1.8): every code the api sends and its status.
 * A Record over the closed union, so a new code doesn't compile until it has a row here.
 */
export const ERROR_STATUS: Readonly<Record<ApiErrorCode, number>> = {
  unauthorized: 401,
  forbidden: 403,
  webhook_secret_missing: 401,
  webhook_secret_invalid: 403,
  not_found: 404,
  invalid_request: 400,
  payload_too_large: 413,
  unsupported_media_type: 415,
  invalid_trigger_type: 422,
  missing_trigger_config: 422,
  unknown_trigger_config: 422,
  invalid_cron: 422,
  dangling_entry: 422,
  duplicate_node_id: 422,
  invalid_node_type: 422,
  missing_required_param: 422,
  unknown_param: 422,
  invalid_param_type: 422,
  invalid_enum_value: 422,
  invalid_output_schema: 422,
  invalid_edge: 422,
  dangling_reference: 422,
  invalid_template: 422,
  invalid_secret_ref: 422,
  invalid_usage: 422,
  invalid_input_schema: 422,
  invalid_on_failure: 422,
  invalid_guards: 422,
  invalid_ai_routes: 422,
  invalid_ai_cache: 422,
  invalid_redaction: 422,
  invalid_connection_ref: 422,
  invalid_operation: 422,
  invalid_prompt_ref: 422,
  invalid_knowledge_base: 422,
  workflow_already_exists: 409,
  workflow_changed: 409,
  workflow_not_published: 409,
  workflow_managed_in_git: 409,
  review_required: 409,
  review_not_open: 409,
  review_stale: 409,
  idempotency_key_reused: 422,
  input_invalid: 422,
  approval_already_decided: 409,
  waitpoint_not_pending: 409,
  run_already_terminal: 409,
  run_not_finished: 409,
  revision_conflict: 409,
  sample_limit_reached: 409,
  comment_limit_reached: 409,
  test_case_limit_reached: 409,
  template_exists: 409,
  slug_taken: 409,
  domain_taken: 409,
  sso_required: 403,
  already_member: 409,
  invite_limit_reached: 409,
  verified_sign_in_not_configured: 409,
  template_limit_reached: 409,
  template_preview_stale: 409,
  template_needs_sample: 409,
  bulk_action_active: 409,
  retention_unavailable: 409,
  bulk_count_changed: 409,
  webhook_limit_reached: 409,
  delivery_in_flight: 409,
  project_not_deletable: 409,
  project_move_invalid: 409,
  project_grant_invalid: 409,
  feature_disabled: 404,
  rate_limited: 429,
  queue_full: 503,
  range_too_large: 422,
  compile_failed: 422,
  compile_upstream_failed: 502,
  provider_key_required: 400,
  model_upstream_failed: 502,
  ai_key_required: 403,
  secrets_unavailable: 503,
  secret_missing: 422,
  connection_secrets_required: 422,
  connection_missing: 422,
  connection_check_refused: 422,
  connection_consent_refused: 422,
  consent_unavailable: 503,
  teams_unavailable: 503,
  slack_link_invalid: 422,
  approval_link_invalid: 422,
  teams_link_invalid: 422,
  spec_refused: 422,
  invalid_mark: 422,
  budget_not_nested: 422,
  eval_suite_version_conflict: 409,
  eval_suite_limit_reached: 409,
  eval_suite_version_limit_reached: 409,
  invalid_eval_case: 422,
  eval_run_limit_reached: 409,
  eval_run_finished: 409,
  invalid_eval_schedule: 422,
  eval_runs_not_comparable: 422,
  route_eval_required: 409,
  invalid_route_evidence: 422,
  route_eval_below_threshold: 409,
  knowledge_base_exists: 409,
  knowledge_base_limit_reached: 409,
  embedding_model_mismatch: 409,
  embedding_upstream_failed: 502,
  environment_not_set: 409,
  promotion_refused: 422,
  key_rotation_in_progress: 409,
  key_limit_reached: 409,
  connection_limit_reached: 409,
  invalid_route_step: 400,
  route_version_conflict: 409,
  route_cache_zero_retention: 400,
  route_limit_reached: 409,
  route_version_limit_reached: 409,
  run_key_mint_in_progress: 409,
  run_key_taken: 409,
  run_key_missing: 409,
  approval_context_mismatch: 409,
  plan_limit_reached: 409,
  org_queue_full: 429,
  webhook_signature_missing: 401,
  webhook_signature_invalid: 403,
  database_unavailable: 503,
  database_busy: 503,
  draining: 503,
  internal_error: 500,
  token_invalid: 400,
  token_expired: 400,
  token_used: 400,
  totp_code_invalid: 400,
  totp_already_enabled: 409,
  totp_required: 409,
  password_required: 409,
  password_incorrect: 400,
  totp_enrolment_required: 403,
  last_sign_in_method: 409,
  sole_org_owner: 409,
  signup_refused: 400,
  signup_unavailable: 503,
  terms_outdated: 409,
  email_unverified: 403,
};

/** One line per code for the OpenAPI description and the README catalogue. */
export const ERROR_DESCRIPTIONS: Readonly<Record<ApiErrorCode, string>> = {
  unauthorized: 'Missing or wrong Bearer token',
  forbidden:
    "An API key without the route's scope, on a route keys can't call, or from another workspace (production profile)",
  webhook_secret_missing: 'No X-Relay-Secret header on a webhook',
  webhook_secret_invalid: 'X-Relay-Secret does not match the workflow secret',
  not_found: 'Unknown workflow, run, approval or route',
  invalid_request: 'Body, params or query fail the schema (unknown keys included)',
  payload_too_large:
    "Body over the route's limit: 1 MiB on the pack routes, less on some production routes",
  unsupported_media_type: 'A body that is not application/json',
  invalid_trigger_type: 'Publish: trigger type not in the catalog',
  missing_trigger_config: 'Publish: webhook secret or schedule cron missing',
  unknown_trigger_config: 'Publish: trigger key the trigger type does not take',
  invalid_cron: 'Publish: cron is not five fields',
  dangling_entry: 'Publish: entry names no node',
  duplicate_node_id: 'Publish: two nodes share an id',
  invalid_node_type: 'Publish: node type not in the catalog',
  missing_required_param: 'Publish: a required catalog param is missing',
  unknown_param: 'Publish: a param the catalog does not list',
  invalid_param_type: 'Publish: a param has the wrong type or is out of range',
  invalid_enum_value: 'Publish: a param is outside its enum',
  invalid_output_schema: 'Publish: output_schema does not compile',
  invalid_edge: 'Publish: an edge key the node type does not take',
  dangling_reference: 'Publish: next, on_true, on_false or a template names no node',
  invalid_template: 'Publish: a template is not a path under trigger.body or nodes.<id>.output',
  invalid_secret_ref:
    'Publish: a {"$secret": "NAME"} reference is malformed or outside http_request headers and body (REQ-223)',
  invalid_usage:
    'Publish: a usage block with RELAY_WORKFLOW_USAGE off, or an example that does not match input_schema (REQ-620)',
  invalid_input_schema:
    'Publish: usage.input_schema uses a keyword or size outside the input_schema grammar, does not compile, or its root is not an object (REQ-620)',
  invalid_on_failure:
    'Publish: on_failure with RELAY_FAILURE_ROUTING off, naming the workflow itself, or on an on_failure workflow (REQ-238)',
  invalid_guards: 'Publish: a guards block with RELAY_AI_INPUT_GUARD off (REQ-499)',
  invalid_ai_routes:
    'Publish: an ai_routes block with RELAY_PROVIDER_CONNECTIONS off, an entry for a node that is not an ai node, a route name the gateway would refuse, or more than 100 entries (REQ-416, production profile)',
  invalid_ai_cache: 'Publish: ai_cache with RELAY_AI_CACHE off (REQ-422, production profile)',
  invalid_redaction:
    'Publish: a redaction path that is not under trigger.body or a node output of this workflow, or an unknown pattern (REQ-571)',
  workflow_already_exists: 'Create with an id that is taken',
  workflow_changed: 'An edit landed while publishing or triggering; retry the same call',
  workflow_not_published: 'Trigger of a draft or unknown-to-publish workflow',
  workflow_managed_in_git:
    'Workflow update, publish, rollback or builder commit: the workflow is managed in Git and the request sent no Relay-Git-Commit header; change the file and deploy it, or detach it at DELETE /workflows/{id}/git-source (REQ-504, production profile)',
  review_required:
    'Publish: publish_requires_review is on and no approved review covers this exact draft; request a review and have another member approve it (REQ-591, production profile)',
  review_not_open:
    'Review decision or withdraw: the review was already decided, withdrawn or superseded (REQ-591)',
  review_stale:
    'Review approve: the draft changed after the review was requested, so the reviewer would approve something they did not see; request a new review (REQ-591)',
  input_invalid:
    "Trigger: the body does not match the serving version's usage.input_schema; details name the first field that fails (production profile, REQ-622)",
  idempotency_key_reused:
    'Trigger: the Idempotency-Key was already used with a different body (production profile)',
  run_not_finished:
    'Re-run or erase of a run that is still queued, running or waiting; only a finished run is re-run or erased (production profile)',
  revision_conflict:
    'Saving the builder layout, saving, committing or discarding a builder draft, or saving a test case, with a revision that is no longer current; read it again and retry (production profile)',
  sample_limit_reached:
    'Adding a sample to a workflow that already has 50 live samples and pins; delete one first (production profile)',
  comment_limit_reached:
    'Adding a review comment to a workflow that already has 1,000 comments (production profile)',
  template_exists:
    'Saving a workspace template under an id that a checked-in or saved template already has (production profile)',
  slug_taken:
    'Creating or renaming an org or workspace with an address another one already has; pick another (production profile)',
  domain_taken:
    'Claiming or verifying an email domain that another org has already proved it owns (production profile, multi mode)',
  sso_required:
    "A password sign-in for an email whose org enforces its own single sign-on; sign in through the org's provider (production profile, multi mode)",
  already_member:
    'Inviting an email that already belongs to someone in the org (production profile)',
  invite_limit_reached:
    'Inviting someone while the org has 200 open invites or made 100 in the last hour; revoke some or wait (production profile)',
  verified_sign_in_not_configured:
    'Creating a workspace invitation on a server with only local sign-in: acceptance needs a verified email, so turn on RELAY_OIDC_LOGIN or RELAY_SAML_LOGIN first (production profile)',
  template_limit_reached:
    'Saving a workspace template when the workspace already keeps 100; delete one first (production profile)',
  template_preview_stale:
    'Saving a workspace template whose preview no longer matches the workflow; preview it again (production profile)',
  template_needs_sample:
    'Previewing a workspace template from a workflow with no trigger sample that the simulator can run (production profile)',
  test_case_limit_reached:
    'Saving a new test case on a workflow that already keeps 20; delete one first (production profile)',
  bulk_action_active:
    'Bulk cancel or re-run while another bulk action of the workspace is still queued or running (production profile)',
  bulk_count_changed:
    'Bulk cancel or re-run whose filter no longer matches expected_count runs; review it again (production profile)',
  retention_unavailable:
    'Set retention or erase: the api has no purge login (DATABASE_PURGE_URL), so nothing would be purged or erased; a null retention is still accepted (production profile)',
  approval_already_decided: 'Approve or reject of an approval that is not pending',
  waitpoint_not_pending:
    'Complete of a waitpoint that already received its event, timed out or was closed by a cancel (REQ-284, production profile)',
  feature_disabled: 'An add-on route whose flag is off (NL_COMPILER_ENABLED)',
  rate_limited:
    'Too many attempts or requests; retry after Retry-After seconds (local login lockout, and limits on /hooks and API keys, production profile; simulations running at once, every profile)',
  queue_full:
    'Trigger or re-run: too many runs are already waiting for a worker; retry after Retry-After seconds (production profile)',
  range_too_large:
    'Audit export or verify, or a bulk cancel or re-run: the range holds more events or runs than one call takes; narrow it (production profile)',
  compile_failed:
    'Compile: the model still broke a rule after the last repair; details lists the issues',
  compile_upstream_failed: 'Compile: the model call failed or timed out',
  provider_key_required:
    "Bring your own key: the call needs the caller's model key in x-relay-provider-key, and a model this server offers (REQ-653, production profile)",
  model_upstream_failed:
    "Bring your own key: the model provider refused the caller's key or the call failed or timed out; nothing was kept (REQ-653, production profile)",
  ai_key_required:
    "Multi mode: the NL compiler or a knowledge-base embedding would spend the operator's model key, and the org's plan doesn't grant operator_ai_key; nothing was called or stored (REQ-754, production profile)",
  run_already_terminal: 'Cancel of a succeeded, failed or cancelled run',
  webhook_limit_reached:
    'Create of a webhook endpoint past the 20 a workspace may have (REQ-237, production profile)',
  project_move_invalid:
    'Create or move of a project under itself, under one of its own projects, or past five levels deep, or a move of the default project out of the root. Retrying does not help (production profile, REQ-451)',
  project_grant_invalid:
    'A project grant for a workspace admin or owner, who is never narrowed and manages grants. Retrying does not help (production profile, REQ-451)',
  project_not_deletable:
    'Delete of the workspace default project, or of a project that still holds workflows or projects; move them out first. Retrying does not help (production profile, REQ-448)',
  delivery_in_flight:
    'Redeliver of a webhook delivery a worker is sending right now; retry once the attempt ends',
  webhook_signature_missing:
    'A signed webhook (REQ-224) without webhook-id, webhook-timestamp and webhook-signature',
  webhook_signature_invalid:
    'A signed webhook whose signature matches neither active signing secret, or whose timestamp is over 5 minutes off',
  secret_missing:
    'Trigger: the workflow references a secret with no active version in this workspace (REQ-223)',
  invalid_connection_ref:
    'Publish: a {"$connection": "NAME"} reference is malformed, outside an http_request header value or a call_operation auth value, or on an http_request whose url has a templated origin; or a call_operation auth value is not a reference (REQ-460, REQ-494, production profile)',
  invalid_operation:
    "Publish: a call_operation pins an operation the workspace hasn't imported, names another method than the operation's, or has literal values that fail the operation's params check (REQ-494, production profile)",
  invalid_prompt_ref:
    'Publish: an ai or agent prompt is a malformed {"$prompt": "<sha256>"} reference, or names a hash no prompt in the workspace has (REQ-282, production profile); eval suite save: the prompt names a hash no prompt in the workspace has, or the prompt registry is off (REQ-500)',
  invalid_knowledge_base:
    'Publish: a retrieve step names a knowledge base the workspace does not have (REQ-475, production profile)',
  connection_check_refused:
    'Connection check: the connection is disabled, its type has no header to send, or the url is not on an allowed origin (REQ-460, production profile)',
  connection_consent_refused:
    'Connection consent: the connection is disabled or is not an oauth2_authorization_code connection; disconnect: it is not an oauth2_authorization_code connection (REQ-466, production profile)',
  consent_unavailable:
    'Connection consent: RELAY_PUBLIC_URL is not set, so there is no address for the provider to send the person back to (REQ-466, production profile)',
  teams_unavailable:
    "Teams activity: the Bot Framework signing keys could not be loaded, so the token can't be checked; the Bot Connector retries (REQ-462, production profile)",
  approval_link_invalid:
    'Email approval link: the link is malformed, not signed by this deployment or past its expiry; open the approval in Relay instead (REQ-464, production profile)',
  teams_link_invalid:
    'Teams link: the code is unknown, already used, past its 10 minutes, or for another Teams account than the one confirmed; press a button in Teams again for a new link (REQ-462, production profile)',
  slack_link_invalid:
    'Slack link: the code is unknown, already used or past its 10 minutes; press a button in Slack again for a new link (REQ-461, production profile)',
  spec_refused:
    'Integration import: the OpenAPI spec is refused as a whole (too large, a remote $ref, an unsupported version and the like); the message names the importer code (REQ-493, production profile)',
  invalid_mark:
    'Integration mark: the uploaded SVG is refused (over 32 KiB, script or event handlers, an external reference, an element outside the allowlist and the like); the message names the first problem (REQ-511, production profile)',
  budget_not_nested:
    'AI budget: the change would leave a budget larger than one it spends inside (a workflow budget or run cap above the workspace budget, or a run cap above the budget of a workflow it applies to), raising the inner one or lowering the outer one alike; details name each pair (REQ-417, production profile)',
  eval_suite_version_conflict:
    'Eval suite: another save landed since the version this one names; details carry the latest version (REQ-283, production profile)',
  eval_suite_limit_reached:
    'Eval suite: the workspace already keeps 100 suites (REQ-283, production profile)',
  eval_suite_version_limit_reached:
    'Eval suite: the suite already has 1000 versions; save it under a new name (REQ-283, production profile)',
  invalid_eval_case:
    'Eval suite: a case expects a field the output_schema does not declare, or a value outside its enum; details name each (REQ-283, production profile)',
  eval_run_limit_reached:
    'Eval run: the workspace already has 3 eval runs queued or running (REQ-283, production profile)',
  eval_run_finished: 'Eval run: the run has already finished (REQ-283, production profile)',
  invalid_eval_schedule:
    'Eval schedule: the cron is not five valid fields, or the timezone is not an IANA zone; details name which (REQ-500, production profile)',
  eval_runs_not_comparable:
    'Eval run compare: the two runs are of different suites (REQ-501, production profile)',
  route_eval_required:
    'Route change: the route has an eval gate, so the change needs evidence (two eval runs) or an override with a reason (REQ-501, production profile)',
  invalid_route_evidence:
    'Route change: an evidence run is unknown, unfinished, of another suite, or not on the route version it must be; details name which (REQ-501, production profile)',
  route_eval_below_threshold:
    "Route change: the new steps' pass rate dropped more than the gate allows; details give the drop (REQ-501, production profile)",
  knowledge_base_exists:
    'Knowledge base: the workspace already has a base with this name (REQ-475, production profile)',
  knowledge_base_limit_reached:
    'Knowledge base: the workspace already keeps 50 bases (REQ-475, production profile)',
  embedding_model_mismatch:
    "Knowledge base: the base was made with another embedding model than the api's EMBEDDINGS_MODEL, and vectors from two models don't compare; make a new base (REQ-475, production profile)",
  embedding_upstream_failed:
    'Knowledge base: the embeddings provider failed or timed out; nothing was stored (REQ-475, production profile)',
  environment_not_set:
    'Promotion: this deployment has no RELAY_ENVIRONMENT, so there is no release path to place a promotion on (REQ-590, production profile)',
  promotion_refused:
    'Promotion export: the version holds a credential that must not leave its deployment (a credential header holding a value at any depth, a credential query key, or userinfo in a url); details name each place (REQ-590, production profile)',
  key_rotation_in_progress:
    'Provider key rotation: the connection already has two active keys; revoke one before adding another (REQ-412, production profile)',
  key_limit_reached:
    'Provider key rotation: the connection holds 50 keys, revoked ones included (REQ-412, production profile)',
  connection_limit_reached:
    'Provider connection: the workspace holds 100 connections, disabled ones included (REQ-411, production profile)',
  invalid_route_step:
    "AI route: a step names a connection this workspace doesn't have, a model outside its catalog, or a model without structured output; details name the step (REQ-415, production profile)",
  route_version_conflict:
    'AI route: the route changed since the version this edit was made from; details carry the latest version to reload (REQ-415, production profile)',
  route_cache_zero_retention:
    'AI route: a route that requires zero retention cannot keep answers in the exact-match cache; details name the cache field (REQ-422, production profile)',
  route_limit_reached:
    'AI route: the workspace holds 100 route names, retired ones included (REQ-415, production profile)',
  route_version_limit_reached:
    'AI route: the route holds 1000 versions; save the chain under a new name (REQ-415, production profile)',
  run_key_mint_in_progress:
    'AI run key: another mint for this workspace is still running; read the run key once it ends (REQ-416, production profile)',
  approval_context_mismatch:
    "Approve or reject with a Relay-Context-SHA256 header that is not the gate's context hash; nothing was decided (REQ-383, production profile)",
  run_key_taken:
    "AI run key: the gateway holds another key under this workspace's run key id, so it minted nothing; an operator renames that key (REQ-416, production profile)",
  run_key_missing:
    'AI route test: the workspace has no run key at the gateway yet; mint one with POST /ai/run-key, then test again (REQ-426, production profile)',
  plan_limit_reached: "A limit of the organization's plan is used up (REQ-752)",
  org_queue_full:
    "Too many of the organization's runs are already waiting for a worker; retry after Retry-After seconds (REQ-743)",
  connection_missing:
    'Trigger: the workflow references a connection this workspace does not have, or one that is disabled (REQ-460, production profile)',
  connection_secrets_required:
    'Put of a connection without `secrets` where it has no earlier version of the same type to keep them from (REQ-460, production profile)',
  secrets_unavailable:
    "The workspace key, or a local user's sealed TOTP secret, can't be opened: its KEK is not configured or the key service is down",
  database_unavailable: 'Postgres is down, paused or out of connections',
  database_busy:
    'A run row lock wait timed out, or a run to erase is in use; retry after Retry-After',
  draining: 'The api is shutting down',
  internal_error: 'Anything unexpected; logged once with the request id',
  token_invalid: 'An emailed sign-up or reset link is not one Relay sent',
  token_expired: 'An emailed sign-up or reset link is past its expiry',
  token_used: 'An emailed sign-up or reset link was already used',
  totp_code_invalid: 'A TOTP code is wrong, already used, or its set-up has lapsed',
  totp_already_enabled: 'TOTP is already on for this account',
  totp_required: 'TOTP stays on: single mode or a shared org requires it',
  password_required: 'TOTP protects a password, and this account signs in through a provider',
  password_incorrect: 'The current password given to confirm an account change is wrong',
  totp_enrolment_required:
    'Someone else shares one of your orgs, so turn on TOTP at #/settings/account first',
  last_sign_in_method:
    'This provider is the only way to sign in to the account; add a password or link another first',
  signup_refused:
    'Sign-up refused a throwaway email address or a failed bot check; use another address or try the check again',
  signup_unavailable:
    'The bot check service did not answer, so sign-up is paused; try again shortly',
  email_unverified:
    'The account has not verified its email yet; open the emailed link or ask for a new one (multi mode)',
  terms_outdated:
    'The terms changed while the form was open; read the current version and accept it',
  sole_org_owner:
    'The account is the only owner of an org or workspace; make someone else an owner, then delete the account',
};

/**
 * Where the production document says more than the graded one: causes only production config
 * can produce. The graded document keeps ERROR_DESCRIPTIONS as it is (REQ-085).
 */
export const PRODUCTION_ERROR_DESCRIPTIONS: Readonly<Partial<Record<ApiErrorCode, string>>> = {
  rate_limited:
    'Too many attempts or requests; retry after Retry-After seconds (local login lockout, and limits on /hooks, API keys and, with RELAY_TENANCY=multi, each signed-in user (REQ-787) and each org, its sessions and keys together (REQ-756); simulations running at once)',
  database_busy:
    'A run row lock wait timed out, a run to erase is in use, or a request held its database connection past DATABASE_HOLD_CAP_MS (REQ-746); retry after Retry-After',
  plan_limit_reached:
    "Multi mode: the organization's plan limit is used up, so a trigger, webhook, schedule, re-run or recovery past the month's runs, or a new workflow past the plan's workflows, is refused; details name the limit key with what is used and what the plan allows. Retrying doesn't help: runs start again next UTC month, and a larger plan lifts either limit; from 80% a successful answer carries Relay-Plan-Warning (REQ-752, production profile)",
};
