import { z } from 'zod';

/** Publish validation codes (D-051..D-054); a contract test keeps this equal to the engine's union. */
export const PUBLISH_ERROR_CODES = [
  'invalid_trigger_type',
  'missing_trigger_config',
  'unknown_trigger_config',
  'invalid_cron',
  'dangling_entry',
  'duplicate_node_id',
  'invalid_node_type',
  'missing_required_param',
  'unknown_param',
  'invalid_param_type',
  'invalid_enum_value',
  'invalid_output_schema',
  'invalid_edge',
  'dangling_reference',
  'invalid_template',
  'invalid_secret_ref',
  'invalid_usage',
  'invalid_input_schema',
  'invalid_on_failure',
  'invalid_guards',
  'invalid_redaction',
  'invalid_connection_ref',
  'invalid_ai_routes',
  'invalid_ai_cache',
  'invalid_operation',
  'invalid_prompt_ref',
  'invalid_knowledge_base',
] as const;

/** Every `error.code` the api can send. The status for each lives in the api's error map. */
export const API_ERROR_CODES = [
  'unauthorized',
  'forbidden',
  'webhook_secret_missing',
  'webhook_secret_invalid',
  'not_found',
  'invalid_request',
  'payload_too_large',
  'unsupported_media_type',
  ...PUBLISH_ERROR_CODES,
  'workflow_already_exists',
  'workflow_changed',
  'workflow_not_published',
  'workflow_managed_in_git',
  'review_required',
  'review_not_open',
  'review_stale',
  'idempotency_key_reused',
  'approval_already_decided',
  'waitpoint_not_pending',
  'run_already_terminal',
  'run_not_finished',
  'revision_conflict',
  'sample_limit_reached',
  'comment_limit_reached',
  'test_case_limit_reached',
  'template_exists',
  'slug_taken',
  'domain_taken',
  'sso_required',
  'already_member',
  'invite_limit_reached',
  // A workspace invitation on a server whose sign-in can't verify an email (REQ-435).
  'verified_sign_in_not_configured',
  'template_limit_reached',
  'template_preview_stale',
  'template_needs_sample',
  'bulk_action_active',
  'bulk_count_changed',
  'retention_unavailable',
  'webhook_limit_reached',
  'delivery_in_flight',
  'project_not_deletable',
  'project_move_invalid',
  'project_grant_invalid',
  'feature_disabled',
  'rate_limited',
  'queue_full',
  'range_too_large',
  'compile_failed',
  'compile_upstream_failed',
  'provider_key_required',
  'model_upstream_failed',
  'ai_key_required',
  'secrets_unavailable',
  'secret_missing',
  'connection_secrets_required',
  'input_invalid',
  'connection_missing',
  'connection_check_refused',
  'connection_consent_refused',
  'consent_unavailable',
  'slack_link_invalid',
  'approval_link_invalid',
  'teams_link_invalid',
  'teams_unavailable',
  'spec_refused',
  'invalid_mark',
  'budget_not_nested',
  'key_rotation_in_progress',
  'key_limit_reached',
  'connection_limit_reached',
  'invalid_route_step',
  'route_version_conflict',
  'route_cache_zero_retention',
  'route_limit_reached',
  'route_version_limit_reached',
  'run_key_mint_in_progress',
  'run_key_taken',
  'run_key_missing',
  'eval_suite_version_conflict',
  'eval_suite_limit_reached',
  'eval_suite_version_limit_reached',
  'invalid_eval_case',
  'eval_run_limit_reached',
  'eval_run_finished',
  'invalid_eval_schedule',
  'eval_runs_not_comparable',
  'route_eval_required',
  'invalid_route_evidence',
  'route_eval_below_threshold',
  'knowledge_base_exists',
  'knowledge_base_limit_reached',
  'embedding_model_mismatch',
  'embedding_upstream_failed',
  'environment_not_set',
  'promotion_refused',
  'approval_context_mismatch',
  // A plan limit of the caller's org is used up (REQ-752).
  'plan_limit_reached',
  // The caller's org already has its plan's queued runs waiting (REQ-743).
  'org_queue_full',
  'webhook_signature_missing',
  'webhook_signature_invalid',
  'database_unavailable',
  'database_busy',
  'draining',
  'internal_error',
  // Emailed sign-up and reset links (REQ-721, REQ-723): one reason each, shown as one line.
  'token_invalid',
  'token_expired',
  'token_used',
  // TOTP set up and turned off from the account page (REQ-725).
  'totp_code_invalid',
  'totp_already_enabled',
  'totp_required',
  'password_required',
  'password_incorrect',
  // A multi-mode account without TOTP whose org is shared: it turns TOTP on at #/account.
  'totp_enrolment_required',
  // Unlinking a provider that is the account's only way to sign in (REQ-722).
  'last_sign_in_method',
  // Deleting an account while it is the only owner of an org (REQ-726).
  'sole_org_owner',
  // Sign-up (REQ-720, REQ-724, REQ-727): a throwaway address or failed bot check, the bot check
  // service down, and terms that changed while the form was open.
  'signup_refused',
  'signup_unavailable',
  'terms_outdated',
  // Local sign-in with the right password before the verify link was spent (REQ-721).
  'email_unverified',
] as const;

/**
 * Codes only production routes send. The graded OpenAPI document leaves them out so the graded
 * contract stays as v1 published it (REQ-085).
 */
export const PRODUCTION_ONLY_ERROR_CODES: readonly ApiErrorCode[] = [
  'project_not_deletable',
  'project_move_invalid',
  'connection_secrets_required',
  'project_grant_invalid',
  'waitpoint_not_pending',
  // A guards block is production-only (REQ-499), so graded publish never sends this.
  'invalid_guards',
  // A redaction block is production-only (REQ-571), so graded publish never sends this.
  'invalid_redaction',
  'invalid_connection_ref',
  // An ai_routes block is production-only (REQ-416), so graded publish never sends this.
  'invalid_ai_routes',
  // ai_cache is production-only (REQ-422), so graded publish never sends this.
  'invalid_ai_cache',
  // call_operation is production-only (REQ-494), so graded publish never sends this.
  'invalid_operation',
  // Prompt references are production-only (REQ-282), so graded publish never sends this.
  'invalid_prompt_ref',
  // retrieve is production-only (REQ-475), so graded publish never sends this.
  'invalid_knowledge_base',
  'connection_missing',
  'connection_check_refused',
  'connection_consent_refused',
  'consent_unavailable',
  'slack_link_invalid',
  'approval_link_invalid',
  'teams_link_invalid',
  'teams_unavailable',
  'spec_refused',
  'invalid_mark',
  'budget_not_nested',
  'key_rotation_in_progress',
  'key_limit_reached',
  'connection_limit_reached',
  // Only a production route sets a Git link (REQ-504), so graded edits never meet one.
  'workflow_managed_in_git',
  // Draft review is production-only (REQ-591): graded publish never asks for one.
  'review_required',
  'review_not_open',
  'review_stale',
  'invalid_route_step',
  'route_version_conflict',
  'route_cache_zero_retention',
  'route_limit_reached',
  'route_version_limit_reached',
  'run_key_mint_in_progress',
  'run_key_taken',
  'run_key_missing',
  'comment_limit_reached',
  'eval_suite_version_conflict',
  'eval_suite_limit_reached',
  'eval_suite_version_limit_reached',
  'invalid_eval_case',
  'eval_run_limit_reached',
  'eval_run_finished',
  'invalid_eval_schedule',
  'eval_runs_not_comparable',
  'route_eval_required',
  'invalid_route_evidence',
  'route_eval_below_threshold',
  'knowledge_base_exists',
  'knowledge_base_limit_reached',
  'embedding_model_mismatch',
  'embedding_upstream_failed',
  'environment_not_set',
  'promotion_refused',
  // The context header is read only with RELAY_APPROVAL_RECEIPTS, a production flag (REQ-383).
  'approval_context_mismatch',
  // Workspace templates are production-only (REQ-345), so graded routes never send these.
  'template_exists',
  'slug_taken',
  'domain_taken',
  'sso_required',
  'already_member',
  'invite_limit_reached',
  // Workspace member routes are production-only (REQ-435).
  'verified_sign_in_not_configured',
  'template_limit_reached',
  'template_preview_stale',
  'template_needs_sample',
  // Sign-up and reset are v3 production routes; graded installs have neither (REQ-721, REQ-723).
  'token_invalid',
  'token_expired',
  'token_used',
  // The account page's TOTP routes are v3 production routes (REQ-725).
  'totp_code_invalid',
  'totp_already_enabled',
  'totp_required',
  'password_required',
  'password_incorrect',
  'totp_enrolment_required',
  'last_sign_in_method',
  'sole_org_owner',
  'signup_refused',
  'signup_unavailable',
  'terms_outdated',
  'email_unverified',
  // The add-ons on the caller's own key are production-only (REQ-653).
  'provider_key_required',
  'model_upstream_failed',
  // Plan limits hold only in multi mode (REQ-752); single mode's plan is unlimited.
  'plan_limit_reached',
  'org_queue_full',
  // Only multi mode refuses the operator's key (REQ-754), and graded installs are single mode.
  'ai_key_required',
];

export type PublishErrorCode = (typeof PUBLISH_ERROR_CODES)[number];
export type ApiErrorCode = (typeof API_ERROR_CODES)[number];

/** One problem in a rejected request; publish validation sends all of them (D-051). */
export const ErrorDetail = z.strictObject({
  code: z.string(),
  /** Dotted path into the request body: `nodes.2.params.to`. */
  path: z.string(),
  message: z.string(),
});

/** The contract error shape (AC §7, REQ-024). `code` is always the first problem's code. */
export const ErrorBody = z.strictObject({
  error: z.strictObject({
    code: z.enum(API_ERROR_CODES),
    message: z.string(),
    details: z.array(ErrorDetail).optional(),
  }),
});

export type ErrorDetail = z.infer<typeof ErrorDetail>;
export type ErrorBody = z.infer<typeof ErrorBody>;
