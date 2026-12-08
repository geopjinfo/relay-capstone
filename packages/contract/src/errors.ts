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
  'budget_not_nested',
  'key_rotation_in_progress',
  'key_limit_reached',
  'invalid_route_step',
  'route_version_conflict',
  'route_limit_reached',
  'route_version_limit_reached',
  'run_key_mint_in_progress',
  'run_key_taken',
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
  'webhook_signature_missing',
  'webhook_signature_invalid',
  'database_unavailable',
  'database_busy',
  'draining',
  'internal_error',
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
  'budget_not_nested',
  'key_rotation_in_progress',
  'key_limit_reached',
  // Only a production route sets a Git link (REQ-504), so graded edits never meet one.
  'workflow_managed_in_git',
  // Draft review is production-only (REQ-591): graded publish never asks for one.
  'review_required',
  'review_not_open',
  'review_stale',
  'invalid_route_step',
  'route_version_conflict',
  'route_limit_reached',
  'route_version_limit_reached',
  'run_key_mint_in_progress',
  'run_key_taken',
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
