// Generated from apps/api/openapi.production.json by openapi-typescript. Do not edit:
// run `pnpm openapi:update` after a route change (REQ-228).

export interface paths {
  '/api-keys': {
    parameters: {
      query?: never;
      header?: never;
      path?: never;
      cookie?: never;
    };
    get: {
      parameters: {
        query?: never;
        header?: never;
        path?: never;
        cookie?: never;
      };
      requestBody?: never;
      responses: {
        /** @description Default Response */
        200: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              api_keys: {
                /** Format: date-time */
                created_at: string;
                expires_at: string | null;
                id: string;
                last_used_at: string | null;
                name: string;
                prefix: string;
                revoked_at: string | null;
                scopes: (
                  | 'workflows:read'
                  | 'workflows:write'
                  | 'runs:read'
                  | 'runs:write'
                  | 'approvals:read'
                  | 'approvals:decide'
                )[];
              }[];
            };
          };
        };
        /** @description Default Response */
        401: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              error: {
                /** @enum {string} */
                code:
                  | 'unauthorized'
                  | 'forbidden'
                  | 'webhook_secret_missing'
                  | 'webhook_secret_invalid'
                  | 'not_found'
                  | 'invalid_request'
                  | 'payload_too_large'
                  | 'unsupported_media_type'
                  | 'invalid_trigger_type'
                  | 'missing_trigger_config'
                  | 'unknown_trigger_config'
                  | 'invalid_cron'
                  | 'dangling_entry'
                  | 'duplicate_node_id'
                  | 'invalid_node_type'
                  | 'missing_required_param'
                  | 'unknown_param'
                  | 'invalid_param_type'
                  | 'invalid_enum_value'
                  | 'invalid_output_schema'
                  | 'invalid_edge'
                  | 'dangling_reference'
                  | 'invalid_template'
                  | 'invalid_secret_ref'
                  | 'invalid_usage'
                  | 'invalid_input_schema'
                  | 'workflow_already_exists'
                  | 'workflow_changed'
                  | 'workflow_not_published'
                  | 'idempotency_key_reused'
                  | 'approval_already_decided'
                  | 'run_already_terminal'
                  | 'run_not_finished'
                  | 'bulk_action_active'
                  | 'bulk_count_changed'
                  | 'retention_unavailable'
                  | 'feature_disabled'
                  | 'rate_limited'
                  | 'queue_full'
                  | 'range_too_large'
                  | 'compile_failed'
                  | 'compile_upstream_failed'
                  | 'secrets_unavailable'
                  | 'secret_missing'
                  | 'webhook_signature_missing'
                  | 'webhook_signature_invalid'
                  | 'database_unavailable'
                  | 'database_busy'
                  | 'draining'
                  | 'internal_error';
                details?: {
                  code: string;
                  message: string;
                  path: string;
                }[];
                message: string;
              };
            };
          };
        };
        /** @description Default Response */
        403: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              error: {
                /** @enum {string} */
                code:
                  | 'unauthorized'
                  | 'forbidden'
                  | 'webhook_secret_missing'
                  | 'webhook_secret_invalid'
                  | 'not_found'
                  | 'invalid_request'
                  | 'payload_too_large'
                  | 'unsupported_media_type'
                  | 'invalid_trigger_type'
                  | 'missing_trigger_config'
                  | 'unknown_trigger_config'
                  | 'invalid_cron'
                  | 'dangling_entry'
                  | 'duplicate_node_id'
                  | 'invalid_node_type'
                  | 'missing_required_param'
                  | 'unknown_param'
                  | 'invalid_param_type'
                  | 'invalid_enum_value'
                  | 'invalid_output_schema'
                  | 'invalid_edge'
                  | 'dangling_reference'
                  | 'invalid_template'
                  | 'invalid_secret_ref'
                  | 'invalid_usage'
                  | 'invalid_input_schema'
                  | 'workflow_already_exists'
                  | 'workflow_changed'
                  | 'workflow_not_published'
                  | 'idempotency_key_reused'
                  | 'approval_already_decided'
                  | 'run_already_terminal'
                  | 'run_not_finished'
                  | 'bulk_action_active'
                  | 'bulk_count_changed'
                  | 'retention_unavailable'
                  | 'feature_disabled'
                  | 'rate_limited'
                  | 'queue_full'
                  | 'range_too_large'
                  | 'compile_failed'
                  | 'compile_upstream_failed'
                  | 'secrets_unavailable'
                  | 'secret_missing'
                  | 'webhook_signature_missing'
                  | 'webhook_signature_invalid'
                  | 'database_unavailable'
                  | 'database_busy'
                  | 'draining'
                  | 'internal_error';
                details?: {
                  code: string;
                  message: string;
                  path: string;
                }[];
                message: string;
              };
            };
          };
        };
        /** @description Default Response */
        500: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              error: {
                /** @enum {string} */
                code:
                  | 'unauthorized'
                  | 'forbidden'
                  | 'webhook_secret_missing'
                  | 'webhook_secret_invalid'
                  | 'not_found'
                  | 'invalid_request'
                  | 'payload_too_large'
                  | 'unsupported_media_type'
                  | 'invalid_trigger_type'
                  | 'missing_trigger_config'
                  | 'unknown_trigger_config'
                  | 'invalid_cron'
                  | 'dangling_entry'
                  | 'duplicate_node_id'
                  | 'invalid_node_type'
                  | 'missing_required_param'
                  | 'unknown_param'
                  | 'invalid_param_type'
                  | 'invalid_enum_value'
                  | 'invalid_output_schema'
                  | 'invalid_edge'
                  | 'dangling_reference'
                  | 'invalid_template'
                  | 'invalid_secret_ref'
                  | 'invalid_usage'
                  | 'invalid_input_schema'
                  | 'workflow_already_exists'
                  | 'workflow_changed'
                  | 'workflow_not_published'
                  | 'idempotency_key_reused'
                  | 'approval_already_decided'
                  | 'run_already_terminal'
                  | 'run_not_finished'
                  | 'bulk_action_active'
                  | 'bulk_count_changed'
                  | 'retention_unavailable'
                  | 'feature_disabled'
                  | 'rate_limited'
                  | 'queue_full'
                  | 'range_too_large'
                  | 'compile_failed'
                  | 'compile_upstream_failed'
                  | 'secrets_unavailable'
                  | 'secret_missing'
                  | 'webhook_signature_missing'
                  | 'webhook_signature_invalid'
                  | 'database_unavailable'
                  | 'database_busy'
                  | 'draining'
                  | 'internal_error';
                details?: {
                  code: string;
                  message: string;
                  path: string;
                }[];
                message: string;
              };
            };
          };
        };
        /** @description Default Response */
        503: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              error: {
                /** @enum {string} */
                code:
                  | 'unauthorized'
                  | 'forbidden'
                  | 'webhook_secret_missing'
                  | 'webhook_secret_invalid'
                  | 'not_found'
                  | 'invalid_request'
                  | 'payload_too_large'
                  | 'unsupported_media_type'
                  | 'invalid_trigger_type'
                  | 'missing_trigger_config'
                  | 'unknown_trigger_config'
                  | 'invalid_cron'
                  | 'dangling_entry'
                  | 'duplicate_node_id'
                  | 'invalid_node_type'
                  | 'missing_required_param'
                  | 'unknown_param'
                  | 'invalid_param_type'
                  | 'invalid_enum_value'
                  | 'invalid_output_schema'
                  | 'invalid_edge'
                  | 'dangling_reference'
                  | 'invalid_template'
                  | 'invalid_secret_ref'
                  | 'invalid_usage'
                  | 'invalid_input_schema'
                  | 'workflow_already_exists'
                  | 'workflow_changed'
                  | 'workflow_not_published'
                  | 'idempotency_key_reused'
                  | 'approval_already_decided'
                  | 'run_already_terminal'
                  | 'run_not_finished'
                  | 'bulk_action_active'
                  | 'bulk_count_changed'
                  | 'retention_unavailable'
                  | 'feature_disabled'
                  | 'rate_limited'
                  | 'queue_full'
                  | 'range_too_large'
                  | 'compile_failed'
                  | 'compile_upstream_failed'
                  | 'secrets_unavailable'
                  | 'secret_missing'
                  | 'webhook_signature_missing'
                  | 'webhook_signature_invalid'
                  | 'database_unavailable'
                  | 'database_busy'
                  | 'draining'
                  | 'internal_error';
                details?: {
                  code: string;
                  message: string;
                  path: string;
                }[];
                message: string;
              };
            };
          };
        };
      };
    };
    put?: never;
    post: {
      parameters: {
        query?: never;
        header?: never;
        path?: never;
        cookie?: never;
      };
      requestBody: {
        content: {
          'application/json': {
            expires_at?: string | null;
            name: string;
            scopes: (
              | 'workflows:read'
              | 'workflows:write'
              | 'runs:read'
              | 'runs:write'
              | 'approvals:read'
              | 'approvals:decide'
            )[];
          };
        };
      };
      responses: {
        /** @description Default Response */
        201: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              /** Format: date-time */
              created_at: string;
              expires_at: string | null;
              id: string;
              key: string;
              last_used_at: string | null;
              name: string;
              prefix: string;
              revoked_at: string | null;
              scopes: (
                | 'workflows:read'
                | 'workflows:write'
                | 'runs:read'
                | 'runs:write'
                | 'approvals:read'
                | 'approvals:decide'
              )[];
            };
          };
        };
        /** @description Default Response */
        400: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              error: {
                /** @enum {string} */
                code:
                  | 'unauthorized'
                  | 'forbidden'
                  | 'webhook_secret_missing'
                  | 'webhook_secret_invalid'
                  | 'not_found'
                  | 'invalid_request'
                  | 'payload_too_large'
                  | 'unsupported_media_type'
                  | 'invalid_trigger_type'
                  | 'missing_trigger_config'
                  | 'unknown_trigger_config'
                  | 'invalid_cron'
                  | 'dangling_entry'
                  | 'duplicate_node_id'
                  | 'invalid_node_type'
                  | 'missing_required_param'
                  | 'unknown_param'
                  | 'invalid_param_type'
                  | 'invalid_enum_value'
                  | 'invalid_output_schema'
                  | 'invalid_edge'
                  | 'dangling_reference'
                  | 'invalid_template'
                  | 'invalid_secret_ref'
                  | 'invalid_usage'
                  | 'invalid_input_schema'
                  | 'workflow_already_exists'
                  | 'workflow_changed'
                  | 'workflow_not_published'
                  | 'idempotency_key_reused'
                  | 'approval_already_decided'
                  | 'run_already_terminal'
                  | 'run_not_finished'
                  | 'bulk_action_active'
                  | 'bulk_count_changed'
                  | 'retention_unavailable'
                  | 'feature_disabled'
                  | 'rate_limited'
                  | 'queue_full'
                  | 'range_too_large'
                  | 'compile_failed'
                  | 'compile_upstream_failed'
                  | 'secrets_unavailable'
                  | 'secret_missing'
                  | 'webhook_signature_missing'
                  | 'webhook_signature_invalid'
                  | 'database_unavailable'
                  | 'database_busy'
                  | 'draining'
                  | 'internal_error';
                details?: {
                  code: string;
                  message: string;
                  path: string;
                }[];
                message: string;
              };
            };
          };
        };
        /** @description Default Response */
        401: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              error: {
                /** @enum {string} */
                code:
                  | 'unauthorized'
                  | 'forbidden'
                  | 'webhook_secret_missing'
                  | 'webhook_secret_invalid'
                  | 'not_found'
                  | 'invalid_request'
                  | 'payload_too_large'
                  | 'unsupported_media_type'
                  | 'invalid_trigger_type'
                  | 'missing_trigger_config'
                  | 'unknown_trigger_config'
                  | 'invalid_cron'
                  | 'dangling_entry'
                  | 'duplicate_node_id'
                  | 'invalid_node_type'
                  | 'missing_required_param'
                  | 'unknown_param'
                  | 'invalid_param_type'
                  | 'invalid_enum_value'
                  | 'invalid_output_schema'
                  | 'invalid_edge'
                  | 'dangling_reference'
                  | 'invalid_template'
                  | 'invalid_secret_ref'
                  | 'invalid_usage'
                  | 'invalid_input_schema'
                  | 'workflow_already_exists'
                  | 'workflow_changed'
                  | 'workflow_not_published'
                  | 'idempotency_key_reused'
                  | 'approval_already_decided'
                  | 'run_already_terminal'
                  | 'run_not_finished'
                  | 'bulk_action_active'
                  | 'bulk_count_changed'
                  | 'retention_unavailable'
                  | 'feature_disabled'
                  | 'rate_limited'
                  | 'queue_full'
                  | 'range_too_large'
                  | 'compile_failed'
                  | 'compile_upstream_failed'
                  | 'secrets_unavailable'
                  | 'secret_missing'
                  | 'webhook_signature_missing'
                  | 'webhook_signature_invalid'
                  | 'database_unavailable'
                  | 'database_busy'
                  | 'draining'
                  | 'internal_error';
                details?: {
                  code: string;
                  message: string;
                  path: string;
                }[];
                message: string;
              };
            };
          };
        };
        /** @description Default Response */
        403: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              error: {
                /** @enum {string} */
                code:
                  | 'unauthorized'
                  | 'forbidden'
                  | 'webhook_secret_missing'
                  | 'webhook_secret_invalid'
                  | 'not_found'
                  | 'invalid_request'
                  | 'payload_too_large'
                  | 'unsupported_media_type'
                  | 'invalid_trigger_type'
                  | 'missing_trigger_config'
                  | 'unknown_trigger_config'
                  | 'invalid_cron'
                  | 'dangling_entry'
                  | 'duplicate_node_id'
                  | 'invalid_node_type'
                  | 'missing_required_param'
                  | 'unknown_param'
                  | 'invalid_param_type'
                  | 'invalid_enum_value'
                  | 'invalid_output_schema'
                  | 'invalid_edge'
                  | 'dangling_reference'
                  | 'invalid_template'
                  | 'invalid_secret_ref'
                  | 'invalid_usage'
                  | 'invalid_input_schema'
                  | 'workflow_already_exists'
                  | 'workflow_changed'
                  | 'workflow_not_published'
                  | 'idempotency_key_reused'
                  | 'approval_already_decided'
                  | 'run_already_terminal'
                  | 'run_not_finished'
                  | 'bulk_action_active'
                  | 'bulk_count_changed'
                  | 'retention_unavailable'
                  | 'feature_disabled'
                  | 'rate_limited'
                  | 'queue_full'
                  | 'range_too_large'
                  | 'compile_failed'
                  | 'compile_upstream_failed'
                  | 'secrets_unavailable'
                  | 'secret_missing'
                  | 'webhook_signature_missing'
                  | 'webhook_signature_invalid'
                  | 'database_unavailable'
                  | 'database_busy'
                  | 'draining'
                  | 'internal_error';
                details?: {
                  code: string;
                  message: string;
                  path: string;
                }[];
                message: string;
              };
            };
          };
        };
        /** @description Default Response */
        404: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              error: {
                /** @enum {string} */
                code:
                  | 'unauthorized'
                  | 'forbidden'
                  | 'webhook_secret_missing'
                  | 'webhook_secret_invalid'
                  | 'not_found'
                  | 'invalid_request'
                  | 'payload_too_large'
                  | 'unsupported_media_type'
                  | 'invalid_trigger_type'
                  | 'missing_trigger_config'
                  | 'unknown_trigger_config'
                  | 'invalid_cron'
                  | 'dangling_entry'
                  | 'duplicate_node_id'
                  | 'invalid_node_type'
                  | 'missing_required_param'
                  | 'unknown_param'
                  | 'invalid_param_type'
                  | 'invalid_enum_value'
                  | 'invalid_output_schema'
                  | 'invalid_edge'
                  | 'dangling_reference'
                  | 'invalid_template'
                  | 'invalid_secret_ref'
                  | 'invalid_usage'
                  | 'invalid_input_schema'
                  | 'workflow_already_exists'
                  | 'workflow_changed'
                  | 'workflow_not_published'
                  | 'idempotency_key_reused'
                  | 'approval_already_decided'
                  | 'run_already_terminal'
                  | 'run_not_finished'
                  | 'bulk_action_active'
                  | 'bulk_count_changed'
                  | 'retention_unavailable'
                  | 'feature_disabled'
                  | 'rate_limited'
                  | 'queue_full'
                  | 'range_too_large'
                  | 'compile_failed'
                  | 'compile_upstream_failed'
                  | 'secrets_unavailable'
                  | 'secret_missing'
                  | 'webhook_signature_missing'
                  | 'webhook_signature_invalid'
                  | 'database_unavailable'
                  | 'database_busy'
                  | 'draining'
                  | 'internal_error';
                details?: {
                  code: string;
                  message: string;
                  path: string;
                }[];
                message: string;
              };
            };
          };
        };
        /** @description Default Response */
        413: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              error: {
                /** @enum {string} */
                code:
                  | 'unauthorized'
                  | 'forbidden'
                  | 'webhook_secret_missing'
                  | 'webhook_secret_invalid'
                  | 'not_found'
                  | 'invalid_request'
                  | 'payload_too_large'
                  | 'unsupported_media_type'
                  | 'invalid_trigger_type'
                  | 'missing_trigger_config'
                  | 'unknown_trigger_config'
                  | 'invalid_cron'
                  | 'dangling_entry'
                  | 'duplicate_node_id'
                  | 'invalid_node_type'
                  | 'missing_required_param'
                  | 'unknown_param'
                  | 'invalid_param_type'
                  | 'invalid_enum_value'
                  | 'invalid_output_schema'
                  | 'invalid_edge'
                  | 'dangling_reference'
                  | 'invalid_template'
                  | 'invalid_secret_ref'
                  | 'invalid_usage'
                  | 'invalid_input_schema'
                  | 'workflow_already_exists'
                  | 'workflow_changed'
                  | 'workflow_not_published'
                  | 'idempotency_key_reused'
                  | 'approval_already_decided'
                  | 'run_already_terminal'
                  | 'run_not_finished'
                  | 'bulk_action_active'
                  | 'bulk_count_changed'
                  | 'retention_unavailable'
                  | 'feature_disabled'
                  | 'rate_limited'
                  | 'queue_full'
                  | 'range_too_large'
                  | 'compile_failed'
                  | 'compile_upstream_failed'
                  | 'secrets_unavailable'
                  | 'secret_missing'
                  | 'webhook_signature_missing'
                  | 'webhook_signature_invalid'
                  | 'database_unavailable'
                  | 'database_busy'
                  | 'draining'
                  | 'internal_error';
                details?: {
                  code: string;
                  message: string;
                  path: string;
                }[];
                message: string;
              };
            };
          };
        };
        /** @description Default Response */
        415: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              error: {
                /** @enum {string} */
                code:
                  | 'unauthorized'
                  | 'forbidden'
                  | 'webhook_secret_missing'
                  | 'webhook_secret_invalid'
                  | 'not_found'
                  | 'invalid_request'
                  | 'payload_too_large'
                  | 'unsupported_media_type'
                  | 'invalid_trigger_type'
                  | 'missing_trigger_config'
                  | 'unknown_trigger_config'
                  | 'invalid_cron'
                  | 'dangling_entry'
                  | 'duplicate_node_id'
                  | 'invalid_node_type'
                  | 'missing_required_param'
                  | 'unknown_param'
                  | 'invalid_param_type'
                  | 'invalid_enum_value'
                  | 'invalid_output_schema'
                  | 'invalid_edge'
                  | 'dangling_reference'
                  | 'invalid_template'
                  | 'invalid_secret_ref'
                  | 'invalid_usage'
                  | 'invalid_input_schema'
                  | 'workflow_already_exists'
                  | 'workflow_changed'
                  | 'workflow_not_published'
                  | 'idempotency_key_reused'
                  | 'approval_already_decided'
                  | 'run_already_terminal'
                  | 'run_not_finished'
                  | 'bulk_action_active'
                  | 'bulk_count_changed'
                  | 'retention_unavailable'
                  | 'feature_disabled'
                  | 'rate_limited'
                  | 'queue_full'
                  | 'range_too_large'
                  | 'compile_failed'
                  | 'compile_upstream_failed'
                  | 'secrets_unavailable'
                  | 'secret_missing'
                  | 'webhook_signature_missing'
                  | 'webhook_signature_invalid'
                  | 'database_unavailable'
                  | 'database_busy'
                  | 'draining'
                  | 'internal_error';
                details?: {
                  code: string;
                  message: string;
                  path: string;
                }[];
                message: string;
              };
            };
          };
        };
        /** @description Default Response */
        500: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              error: {
                /** @enum {string} */
                code:
                  | 'unauthorized'
                  | 'forbidden'
                  | 'webhook_secret_missing'
                  | 'webhook_secret_invalid'
                  | 'not_found'
                  | 'invalid_request'
                  | 'payload_too_large'
                  | 'unsupported_media_type'
                  | 'invalid_trigger_type'
                  | 'missing_trigger_config'
                  | 'unknown_trigger_config'
                  | 'invalid_cron'
                  | 'dangling_entry'
                  | 'duplicate_node_id'
                  | 'invalid_node_type'
                  | 'missing_required_param'
                  | 'unknown_param'
                  | 'invalid_param_type'
                  | 'invalid_enum_value'
                  | 'invalid_output_schema'
                  | 'invalid_edge'
                  | 'dangling_reference'
                  | 'invalid_template'
                  | 'invalid_secret_ref'
                  | 'invalid_usage'
                  | 'invalid_input_schema'
                  | 'workflow_already_exists'
                  | 'workflow_changed'
                  | 'workflow_not_published'
                  | 'idempotency_key_reused'
                  | 'approval_already_decided'
                  | 'run_already_terminal'
                  | 'run_not_finished'
                  | 'bulk_action_active'
                  | 'bulk_count_changed'
                  | 'retention_unavailable'
                  | 'feature_disabled'
                  | 'rate_limited'
                  | 'queue_full'
                  | 'range_too_large'
                  | 'compile_failed'
                  | 'compile_upstream_failed'
                  | 'secrets_unavailable'
                  | 'secret_missing'
                  | 'webhook_signature_missing'
                  | 'webhook_signature_invalid'
                  | 'database_unavailable'
                  | 'database_busy'
                  | 'draining'
                  | 'internal_error';
                details?: {
                  code: string;
                  message: string;
                  path: string;
                }[];
                message: string;
              };
            };
          };
        };
        /** @description Default Response */
        503: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              error: {
                /** @enum {string} */
                code:
                  | 'unauthorized'
                  | 'forbidden'
                  | 'webhook_secret_missing'
                  | 'webhook_secret_invalid'
                  | 'not_found'
                  | 'invalid_request'
                  | 'payload_too_large'
                  | 'unsupported_media_type'
                  | 'invalid_trigger_type'
                  | 'missing_trigger_config'
                  | 'unknown_trigger_config'
                  | 'invalid_cron'
                  | 'dangling_entry'
                  | 'duplicate_node_id'
                  | 'invalid_node_type'
                  | 'missing_required_param'
                  | 'unknown_param'
                  | 'invalid_param_type'
                  | 'invalid_enum_value'
                  | 'invalid_output_schema'
                  | 'invalid_edge'
                  | 'dangling_reference'
                  | 'invalid_template'
                  | 'invalid_secret_ref'
                  | 'invalid_usage'
                  | 'invalid_input_schema'
                  | 'workflow_already_exists'
                  | 'workflow_changed'
                  | 'workflow_not_published'
                  | 'idempotency_key_reused'
                  | 'approval_already_decided'
                  | 'run_already_terminal'
                  | 'run_not_finished'
                  | 'bulk_action_active'
                  | 'bulk_count_changed'
                  | 'retention_unavailable'
                  | 'feature_disabled'
                  | 'rate_limited'
                  | 'queue_full'
                  | 'range_too_large'
                  | 'compile_failed'
                  | 'compile_upstream_failed'
                  | 'secrets_unavailable'
                  | 'secret_missing'
                  | 'webhook_signature_missing'
                  | 'webhook_signature_invalid'
                  | 'database_unavailable'
                  | 'database_busy'
                  | 'draining'
                  | 'internal_error';
                details?: {
                  code: string;
                  message: string;
                  path: string;
                }[];
                message: string;
              };
            };
          };
        };
      };
    };
    delete?: never;
    options?: never;
    head?: never;
    patch?: never;
    trace?: never;
  };
  '/api-keys/{keyId}': {
    parameters: {
      query?: never;
      header?: never;
      path?: never;
      cookie?: never;
    };
    get: {
      parameters: {
        query?: never;
        header?: never;
        path: {
          keyId: string;
        };
        cookie?: never;
      };
      requestBody?: never;
      responses: {
        /** @description Default Response */
        200: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              /** Format: date-time */
              created_at: string;
              expires_at: string | null;
              id: string;
              last_used_at: string | null;
              name: string;
              prefix: string;
              revoked_at: string | null;
              scopes: (
                | 'workflows:read'
                | 'workflows:write'
                | 'runs:read'
                | 'runs:write'
                | 'approvals:read'
                | 'approvals:decide'
              )[];
            };
          };
        };
        /** @description Default Response */
        400: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              error: {
                /** @enum {string} */
                code:
                  | 'unauthorized'
                  | 'forbidden'
                  | 'webhook_secret_missing'
                  | 'webhook_secret_invalid'
                  | 'not_found'
                  | 'invalid_request'
                  | 'payload_too_large'
                  | 'unsupported_media_type'
                  | 'invalid_trigger_type'
                  | 'missing_trigger_config'
                  | 'unknown_trigger_config'
                  | 'invalid_cron'
                  | 'dangling_entry'
                  | 'duplicate_node_id'
                  | 'invalid_node_type'
                  | 'missing_required_param'
                  | 'unknown_param'
                  | 'invalid_param_type'
                  | 'invalid_enum_value'
                  | 'invalid_output_schema'
                  | 'invalid_edge'
                  | 'dangling_reference'
                  | 'invalid_template'
                  | 'invalid_secret_ref'
                  | 'invalid_usage'
                  | 'invalid_input_schema'
                  | 'workflow_already_exists'
                  | 'workflow_changed'
                  | 'workflow_not_published'
                  | 'idempotency_key_reused'
                  | 'approval_already_decided'
                  | 'run_already_terminal'
                  | 'run_not_finished'
                  | 'bulk_action_active'
                  | 'bulk_count_changed'
                  | 'retention_unavailable'
                  | 'feature_disabled'
                  | 'rate_limited'
                  | 'queue_full'
                  | 'range_too_large'
                  | 'compile_failed'
                  | 'compile_upstream_failed'
                  | 'secrets_unavailable'
                  | 'secret_missing'
                  | 'webhook_signature_missing'
                  | 'webhook_signature_invalid'
                  | 'database_unavailable'
                  | 'database_busy'
                  | 'draining'
                  | 'internal_error';
                details?: {
                  code: string;
                  message: string;
                  path: string;
                }[];
                message: string;
              };
            };
          };
        };
        /** @description Default Response */
        401: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              error: {
                /** @enum {string} */
                code:
                  | 'unauthorized'
                  | 'forbidden'
                  | 'webhook_secret_missing'
                  | 'webhook_secret_invalid'
                  | 'not_found'
                  | 'invalid_request'
                  | 'payload_too_large'
                  | 'unsupported_media_type'
                  | 'invalid_trigger_type'
                  | 'missing_trigger_config'
                  | 'unknown_trigger_config'
                  | 'invalid_cron'
                  | 'dangling_entry'
                  | 'duplicate_node_id'
                  | 'invalid_node_type'
                  | 'missing_required_param'
                  | 'unknown_param'
                  | 'invalid_param_type'
                  | 'invalid_enum_value'
                  | 'invalid_output_schema'
                  | 'invalid_edge'
                  | 'dangling_reference'
                  | 'invalid_template'
                  | 'invalid_secret_ref'
                  | 'invalid_usage'
                  | 'invalid_input_schema'
                  | 'workflow_already_exists'
                  | 'workflow_changed'
                  | 'workflow_not_published'
                  | 'idempotency_key_reused'
                  | 'approval_already_decided'
                  | 'run_already_terminal'
                  | 'run_not_finished'
                  | 'bulk_action_active'
                  | 'bulk_count_changed'
                  | 'retention_unavailable'
                  | 'feature_disabled'
                  | 'rate_limited'
                  | 'queue_full'
                  | 'range_too_large'
                  | 'compile_failed'
                  | 'compile_upstream_failed'
                  | 'secrets_unavailable'
                  | 'secret_missing'
                  | 'webhook_signature_missing'
                  | 'webhook_signature_invalid'
                  | 'database_unavailable'
                  | 'database_busy'
                  | 'draining'
                  | 'internal_error';
                details?: {
                  code: string;
                  message: string;
                  path: string;
                }[];
                message: string;
              };
            };
          };
        };
        /** @description Default Response */
        403: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              error: {
                /** @enum {string} */
                code:
                  | 'unauthorized'
                  | 'forbidden'
                  | 'webhook_secret_missing'
                  | 'webhook_secret_invalid'
                  | 'not_found'
                  | 'invalid_request'
                  | 'payload_too_large'
                  | 'unsupported_media_type'
                  | 'invalid_trigger_type'
                  | 'missing_trigger_config'
                  | 'unknown_trigger_config'
                  | 'invalid_cron'
                  | 'dangling_entry'
                  | 'duplicate_node_id'
                  | 'invalid_node_type'
                  | 'missing_required_param'
                  | 'unknown_param'
                  | 'invalid_param_type'
                  | 'invalid_enum_value'
                  | 'invalid_output_schema'
                  | 'invalid_edge'
                  | 'dangling_reference'
                  | 'invalid_template'
                  | 'invalid_secret_ref'
                  | 'invalid_usage'
                  | 'invalid_input_schema'
                  | 'workflow_already_exists'
                  | 'workflow_changed'
                  | 'workflow_not_published'
                  | 'idempotency_key_reused'
                  | 'approval_already_decided'
                  | 'run_already_terminal'
                  | 'run_not_finished'
                  | 'bulk_action_active'
                  | 'bulk_count_changed'
                  | 'retention_unavailable'
                  | 'feature_disabled'
                  | 'rate_limited'
                  | 'queue_full'
                  | 'range_too_large'
                  | 'compile_failed'
                  | 'compile_upstream_failed'
                  | 'secrets_unavailable'
                  | 'secret_missing'
                  | 'webhook_signature_missing'
                  | 'webhook_signature_invalid'
                  | 'database_unavailable'
                  | 'database_busy'
                  | 'draining'
                  | 'internal_error';
                details?: {
                  code: string;
                  message: string;
                  path: string;
                }[];
                message: string;
              };
            };
          };
        };
        /** @description Default Response */
        404: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              error: {
                /** @enum {string} */
                code:
                  | 'unauthorized'
                  | 'forbidden'
                  | 'webhook_secret_missing'
                  | 'webhook_secret_invalid'
                  | 'not_found'
                  | 'invalid_request'
                  | 'payload_too_large'
                  | 'unsupported_media_type'
                  | 'invalid_trigger_type'
                  | 'missing_trigger_config'
                  | 'unknown_trigger_config'
                  | 'invalid_cron'
                  | 'dangling_entry'
                  | 'duplicate_node_id'
                  | 'invalid_node_type'
                  | 'missing_required_param'
                  | 'unknown_param'
                  | 'invalid_param_type'
                  | 'invalid_enum_value'
                  | 'invalid_output_schema'
                  | 'invalid_edge'
                  | 'dangling_reference'
                  | 'invalid_template'
                  | 'invalid_secret_ref'
                  | 'invalid_usage'
                  | 'invalid_input_schema'
                  | 'workflow_already_exists'
                  | 'workflow_changed'
                  | 'workflow_not_published'
                  | 'idempotency_key_reused'
                  | 'approval_already_decided'
                  | 'run_already_terminal'
                  | 'run_not_finished'
                  | 'bulk_action_active'
                  | 'bulk_count_changed'
                  | 'retention_unavailable'
                  | 'feature_disabled'
                  | 'rate_limited'
                  | 'queue_full'
                  | 'range_too_large'
                  | 'compile_failed'
                  | 'compile_upstream_failed'
                  | 'secrets_unavailable'
                  | 'secret_missing'
                  | 'webhook_signature_missing'
                  | 'webhook_signature_invalid'
                  | 'database_unavailable'
                  | 'database_busy'
                  | 'draining'
                  | 'internal_error';
                details?: {
                  code: string;
                  message: string;
                  path: string;
                }[];
                message: string;
              };
            };
          };
        };
        /** @description Default Response */
        500: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              error: {
                /** @enum {string} */
                code:
                  | 'unauthorized'
                  | 'forbidden'
                  | 'webhook_secret_missing'
                  | 'webhook_secret_invalid'
                  | 'not_found'
                  | 'invalid_request'
                  | 'payload_too_large'
                  | 'unsupported_media_type'
                  | 'invalid_trigger_type'
                  | 'missing_trigger_config'
                  | 'unknown_trigger_config'
                  | 'invalid_cron'
                  | 'dangling_entry'
                  | 'duplicate_node_id'
                  | 'invalid_node_type'
                  | 'missing_required_param'
                  | 'unknown_param'
                  | 'invalid_param_type'
                  | 'invalid_enum_value'
                  | 'invalid_output_schema'
                  | 'invalid_edge'
                  | 'dangling_reference'
                  | 'invalid_template'
                  | 'invalid_secret_ref'
                  | 'invalid_usage'
                  | 'invalid_input_schema'
                  | 'workflow_already_exists'
                  | 'workflow_changed'
                  | 'workflow_not_published'
                  | 'idempotency_key_reused'
                  | 'approval_already_decided'
                  | 'run_already_terminal'
                  | 'run_not_finished'
                  | 'bulk_action_active'
                  | 'bulk_count_changed'
                  | 'retention_unavailable'
                  | 'feature_disabled'
                  | 'rate_limited'
                  | 'queue_full'
                  | 'range_too_large'
                  | 'compile_failed'
                  | 'compile_upstream_failed'
                  | 'secrets_unavailable'
                  | 'secret_missing'
                  | 'webhook_signature_missing'
                  | 'webhook_signature_invalid'
                  | 'database_unavailable'
                  | 'database_busy'
                  | 'draining'
                  | 'internal_error';
                details?: {
                  code: string;
                  message: string;
                  path: string;
                }[];
                message: string;
              };
            };
          };
        };
        /** @description Default Response */
        503: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              error: {
                /** @enum {string} */
                code:
                  | 'unauthorized'
                  | 'forbidden'
                  | 'webhook_secret_missing'
                  | 'webhook_secret_invalid'
                  | 'not_found'
                  | 'invalid_request'
                  | 'payload_too_large'
                  | 'unsupported_media_type'
                  | 'invalid_trigger_type'
                  | 'missing_trigger_config'
                  | 'unknown_trigger_config'
                  | 'invalid_cron'
                  | 'dangling_entry'
                  | 'duplicate_node_id'
                  | 'invalid_node_type'
                  | 'missing_required_param'
                  | 'unknown_param'
                  | 'invalid_param_type'
                  | 'invalid_enum_value'
                  | 'invalid_output_schema'
                  | 'invalid_edge'
                  | 'dangling_reference'
                  | 'invalid_template'
                  | 'invalid_secret_ref'
                  | 'invalid_usage'
                  | 'invalid_input_schema'
                  | 'workflow_already_exists'
                  | 'workflow_changed'
                  | 'workflow_not_published'
                  | 'idempotency_key_reused'
                  | 'approval_already_decided'
                  | 'run_already_terminal'
                  | 'run_not_finished'
                  | 'bulk_action_active'
                  | 'bulk_count_changed'
                  | 'retention_unavailable'
                  | 'feature_disabled'
                  | 'rate_limited'
                  | 'queue_full'
                  | 'range_too_large'
                  | 'compile_failed'
                  | 'compile_upstream_failed'
                  | 'secrets_unavailable'
                  | 'secret_missing'
                  | 'webhook_signature_missing'
                  | 'webhook_signature_invalid'
                  | 'database_unavailable'
                  | 'database_busy'
                  | 'draining'
                  | 'internal_error';
                details?: {
                  code: string;
                  message: string;
                  path: string;
                }[];
                message: string;
              };
            };
          };
        };
      };
    };
    put?: never;
    post?: never;
    delete?: never;
    options?: never;
    head?: never;
    patch?: never;
    trace?: never;
  };
  '/api-keys/{keyId}/revoke': {
    parameters: {
      query?: never;
      header?: never;
      path?: never;
      cookie?: never;
    };
    get?: never;
    put?: never;
    post: {
      parameters: {
        query?: never;
        header?: never;
        path: {
          keyId: string;
        };
        cookie?: never;
      };
      requestBody: {
        content: {
          'application/json': Record<string, never> | null;
        };
      };
      responses: {
        /** @description Default Response */
        200: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              /** Format: date-time */
              created_at: string;
              expires_at: string | null;
              id: string;
              last_used_at: string | null;
              name: string;
              prefix: string;
              revoked_at: string | null;
              scopes: (
                | 'workflows:read'
                | 'workflows:write'
                | 'runs:read'
                | 'runs:write'
                | 'approvals:read'
                | 'approvals:decide'
              )[];
            };
          };
        };
        /** @description Default Response */
        400: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              error: {
                /** @enum {string} */
                code:
                  | 'unauthorized'
                  | 'forbidden'
                  | 'webhook_secret_missing'
                  | 'webhook_secret_invalid'
                  | 'not_found'
                  | 'invalid_request'
                  | 'payload_too_large'
                  | 'unsupported_media_type'
                  | 'invalid_trigger_type'
                  | 'missing_trigger_config'
                  | 'unknown_trigger_config'
                  | 'invalid_cron'
                  | 'dangling_entry'
                  | 'duplicate_node_id'
                  | 'invalid_node_type'
                  | 'missing_required_param'
                  | 'unknown_param'
                  | 'invalid_param_type'
                  | 'invalid_enum_value'
                  | 'invalid_output_schema'
                  | 'invalid_edge'
                  | 'dangling_reference'
                  | 'invalid_template'
                  | 'invalid_secret_ref'
                  | 'invalid_usage'
                  | 'invalid_input_schema'
                  | 'workflow_already_exists'
                  | 'workflow_changed'
                  | 'workflow_not_published'
                  | 'idempotency_key_reused'
                  | 'approval_already_decided'
                  | 'run_already_terminal'
                  | 'run_not_finished'
                  | 'bulk_action_active'
                  | 'bulk_count_changed'
                  | 'retention_unavailable'
                  | 'feature_disabled'
                  | 'rate_limited'
                  | 'queue_full'
                  | 'range_too_large'
                  | 'compile_failed'
                  | 'compile_upstream_failed'
                  | 'secrets_unavailable'
                  | 'secret_missing'
                  | 'webhook_signature_missing'
                  | 'webhook_signature_invalid'
                  | 'database_unavailable'
                  | 'database_busy'
                  | 'draining'
                  | 'internal_error';
                details?: {
                  code: string;
                  message: string;
                  path: string;
                }[];
                message: string;
              };
            };
          };
        };
        /** @description Default Response */
        401: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              error: {
                /** @enum {string} */
                code:
                  | 'unauthorized'
                  | 'forbidden'
                  | 'webhook_secret_missing'
                  | 'webhook_secret_invalid'
                  | 'not_found'
                  | 'invalid_request'
                  | 'payload_too_large'
                  | 'unsupported_media_type'
                  | 'invalid_trigger_type'
                  | 'missing_trigger_config'
                  | 'unknown_trigger_config'
                  | 'invalid_cron'
                  | 'dangling_entry'
                  | 'duplicate_node_id'
                  | 'invalid_node_type'
                  | 'missing_required_param'
                  | 'unknown_param'
                  | 'invalid_param_type'
                  | 'invalid_enum_value'
                  | 'invalid_output_schema'
                  | 'invalid_edge'
                  | 'dangling_reference'
                  | 'invalid_template'
                  | 'invalid_secret_ref'
                  | 'invalid_usage'
                  | 'invalid_input_schema'
                  | 'workflow_already_exists'
                  | 'workflow_changed'
                  | 'workflow_not_published'
                  | 'idempotency_key_reused'
                  | 'approval_already_decided'
                  | 'run_already_terminal'
                  | 'run_not_finished'
                  | 'bulk_action_active'
                  | 'bulk_count_changed'
                  | 'retention_unavailable'
                  | 'feature_disabled'
                  | 'rate_limited'
                  | 'queue_full'
                  | 'range_too_large'
                  | 'compile_failed'
                  | 'compile_upstream_failed'
                  | 'secrets_unavailable'
                  | 'secret_missing'
                  | 'webhook_signature_missing'
                  | 'webhook_signature_invalid'
                  | 'database_unavailable'
                  | 'database_busy'
                  | 'draining'
                  | 'internal_error';
                details?: {
                  code: string;
                  message: string;
                  path: string;
                }[];
                message: string;
              };
            };
          };
        };
        /** @description Default Response */
        403: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              error: {
                /** @enum {string} */
                code:
                  | 'unauthorized'
                  | 'forbidden'
                  | 'webhook_secret_missing'
                  | 'webhook_secret_invalid'
                  | 'not_found'
                  | 'invalid_request'
                  | 'payload_too_large'
                  | 'unsupported_media_type'
                  | 'invalid_trigger_type'
                  | 'missing_trigger_config'
                  | 'unknown_trigger_config'
                  | 'invalid_cron'
                  | 'dangling_entry'
                  | 'duplicate_node_id'
                  | 'invalid_node_type'
                  | 'missing_required_param'
                  | 'unknown_param'
                  | 'invalid_param_type'
                  | 'invalid_enum_value'
                  | 'invalid_output_schema'
                  | 'invalid_edge'
                  | 'dangling_reference'
                  | 'invalid_template'
                  | 'invalid_secret_ref'
                  | 'invalid_usage'
                  | 'invalid_input_schema'
                  | 'workflow_already_exists'
                  | 'workflow_changed'
                  | 'workflow_not_published'
                  | 'idempotency_key_reused'
                  | 'approval_already_decided'
                  | 'run_already_terminal'
                  | 'run_not_finished'
                  | 'bulk_action_active'
                  | 'bulk_count_changed'
                  | 'retention_unavailable'
                  | 'feature_disabled'
                  | 'rate_limited'
                  | 'queue_full'
                  | 'range_too_large'
                  | 'compile_failed'
                  | 'compile_upstream_failed'
                  | 'secrets_unavailable'
                  | 'secret_missing'
                  | 'webhook_signature_missing'
                  | 'webhook_signature_invalid'
                  | 'database_unavailable'
                  | 'database_busy'
                  | 'draining'
                  | 'internal_error';
                details?: {
                  code: string;
                  message: string;
                  path: string;
                }[];
                message: string;
              };
            };
          };
        };
        /** @description Default Response */
        404: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              error: {
                /** @enum {string} */
                code:
                  | 'unauthorized'
                  | 'forbidden'
                  | 'webhook_secret_missing'
                  | 'webhook_secret_invalid'
                  | 'not_found'
                  | 'invalid_request'
                  | 'payload_too_large'
                  | 'unsupported_media_type'
                  | 'invalid_trigger_type'
                  | 'missing_trigger_config'
                  | 'unknown_trigger_config'
                  | 'invalid_cron'
                  | 'dangling_entry'
                  | 'duplicate_node_id'
                  | 'invalid_node_type'
                  | 'missing_required_param'
                  | 'unknown_param'
                  | 'invalid_param_type'
                  | 'invalid_enum_value'
                  | 'invalid_output_schema'
                  | 'invalid_edge'
                  | 'dangling_reference'
                  | 'invalid_template'
                  | 'invalid_secret_ref'
                  | 'invalid_usage'
                  | 'invalid_input_schema'
                  | 'workflow_already_exists'
                  | 'workflow_changed'
                  | 'workflow_not_published'
                  | 'idempotency_key_reused'
                  | 'approval_already_decided'
                  | 'run_already_terminal'
                  | 'run_not_finished'
                  | 'bulk_action_active'
                  | 'bulk_count_changed'
                  | 'retention_unavailable'
                  | 'feature_disabled'
                  | 'rate_limited'
                  | 'queue_full'
                  | 'range_too_large'
                  | 'compile_failed'
                  | 'compile_upstream_failed'
                  | 'secrets_unavailable'
                  | 'secret_missing'
                  | 'webhook_signature_missing'
                  | 'webhook_signature_invalid'
                  | 'database_unavailable'
                  | 'database_busy'
                  | 'draining'
                  | 'internal_error';
                details?: {
                  code: string;
                  message: string;
                  path: string;
                }[];
                message: string;
              };
            };
          };
        };
        /** @description Default Response */
        413: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              error: {
                /** @enum {string} */
                code:
                  | 'unauthorized'
                  | 'forbidden'
                  | 'webhook_secret_missing'
                  | 'webhook_secret_invalid'
                  | 'not_found'
                  | 'invalid_request'
                  | 'payload_too_large'
                  | 'unsupported_media_type'
                  | 'invalid_trigger_type'
                  | 'missing_trigger_config'
                  | 'unknown_trigger_config'
                  | 'invalid_cron'
                  | 'dangling_entry'
                  | 'duplicate_node_id'
                  | 'invalid_node_type'
                  | 'missing_required_param'
                  | 'unknown_param'
                  | 'invalid_param_type'
                  | 'invalid_enum_value'
                  | 'invalid_output_schema'
                  | 'invalid_edge'
                  | 'dangling_reference'
                  | 'invalid_template'
                  | 'invalid_secret_ref'
                  | 'invalid_usage'
                  | 'invalid_input_schema'
                  | 'workflow_already_exists'
                  | 'workflow_changed'
                  | 'workflow_not_published'
                  | 'idempotency_key_reused'
                  | 'approval_already_decided'
                  | 'run_already_terminal'
                  | 'run_not_finished'
                  | 'bulk_action_active'
                  | 'bulk_count_changed'
                  | 'retention_unavailable'
                  | 'feature_disabled'
                  | 'rate_limited'
                  | 'queue_full'
                  | 'range_too_large'
                  | 'compile_failed'
                  | 'compile_upstream_failed'
                  | 'secrets_unavailable'
                  | 'secret_missing'
                  | 'webhook_signature_missing'
                  | 'webhook_signature_invalid'
                  | 'database_unavailable'
                  | 'database_busy'
                  | 'draining'
                  | 'internal_error';
                details?: {
                  code: string;
                  message: string;
                  path: string;
                }[];
                message: string;
              };
            };
          };
        };
        /** @description Default Response */
        415: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              error: {
                /** @enum {string} */
                code:
                  | 'unauthorized'
                  | 'forbidden'
                  | 'webhook_secret_missing'
                  | 'webhook_secret_invalid'
                  | 'not_found'
                  | 'invalid_request'
                  | 'payload_too_large'
                  | 'unsupported_media_type'
                  | 'invalid_trigger_type'
                  | 'missing_trigger_config'
                  | 'unknown_trigger_config'
                  | 'invalid_cron'
                  | 'dangling_entry'
                  | 'duplicate_node_id'
                  | 'invalid_node_type'
                  | 'missing_required_param'
                  | 'unknown_param'
                  | 'invalid_param_type'
                  | 'invalid_enum_value'
                  | 'invalid_output_schema'
                  | 'invalid_edge'
                  | 'dangling_reference'
                  | 'invalid_template'
                  | 'invalid_secret_ref'
                  | 'invalid_usage'
                  | 'invalid_input_schema'
                  | 'workflow_already_exists'
                  | 'workflow_changed'
                  | 'workflow_not_published'
                  | 'idempotency_key_reused'
                  | 'approval_already_decided'
                  | 'run_already_terminal'
                  | 'run_not_finished'
                  | 'bulk_action_active'
                  | 'bulk_count_changed'
                  | 'retention_unavailable'
                  | 'feature_disabled'
                  | 'rate_limited'
                  | 'queue_full'
                  | 'range_too_large'
                  | 'compile_failed'
                  | 'compile_upstream_failed'
                  | 'secrets_unavailable'
                  | 'secret_missing'
                  | 'webhook_signature_missing'
                  | 'webhook_signature_invalid'
                  | 'database_unavailable'
                  | 'database_busy'
                  | 'draining'
                  | 'internal_error';
                details?: {
                  code: string;
                  message: string;
                  path: string;
                }[];
                message: string;
              };
            };
          };
        };
        /** @description Default Response */
        500: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              error: {
                /** @enum {string} */
                code:
                  | 'unauthorized'
                  | 'forbidden'
                  | 'webhook_secret_missing'
                  | 'webhook_secret_invalid'
                  | 'not_found'
                  | 'invalid_request'
                  | 'payload_too_large'
                  | 'unsupported_media_type'
                  | 'invalid_trigger_type'
                  | 'missing_trigger_config'
                  | 'unknown_trigger_config'
                  | 'invalid_cron'
                  | 'dangling_entry'
                  | 'duplicate_node_id'
                  | 'invalid_node_type'
                  | 'missing_required_param'
                  | 'unknown_param'
                  | 'invalid_param_type'
                  | 'invalid_enum_value'
                  | 'invalid_output_schema'
                  | 'invalid_edge'
                  | 'dangling_reference'
                  | 'invalid_template'
                  | 'invalid_secret_ref'
                  | 'invalid_usage'
                  | 'invalid_input_schema'
                  | 'workflow_already_exists'
                  | 'workflow_changed'
                  | 'workflow_not_published'
                  | 'idempotency_key_reused'
                  | 'approval_already_decided'
                  | 'run_already_terminal'
                  | 'run_not_finished'
                  | 'bulk_action_active'
                  | 'bulk_count_changed'
                  | 'retention_unavailable'
                  | 'feature_disabled'
                  | 'rate_limited'
                  | 'queue_full'
                  | 'range_too_large'
                  | 'compile_failed'
                  | 'compile_upstream_failed'
                  | 'secrets_unavailable'
                  | 'secret_missing'
                  | 'webhook_signature_missing'
                  | 'webhook_signature_invalid'
                  | 'database_unavailable'
                  | 'database_busy'
                  | 'draining'
                  | 'internal_error';
                details?: {
                  code: string;
                  message: string;
                  path: string;
                }[];
                message: string;
              };
            };
          };
        };
        /** @description Default Response */
        503: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              error: {
                /** @enum {string} */
                code:
                  | 'unauthorized'
                  | 'forbidden'
                  | 'webhook_secret_missing'
                  | 'webhook_secret_invalid'
                  | 'not_found'
                  | 'invalid_request'
                  | 'payload_too_large'
                  | 'unsupported_media_type'
                  | 'invalid_trigger_type'
                  | 'missing_trigger_config'
                  | 'unknown_trigger_config'
                  | 'invalid_cron'
                  | 'dangling_entry'
                  | 'duplicate_node_id'
                  | 'invalid_node_type'
                  | 'missing_required_param'
                  | 'unknown_param'
                  | 'invalid_param_type'
                  | 'invalid_enum_value'
                  | 'invalid_output_schema'
                  | 'invalid_edge'
                  | 'dangling_reference'
                  | 'invalid_template'
                  | 'invalid_secret_ref'
                  | 'invalid_usage'
                  | 'invalid_input_schema'
                  | 'workflow_already_exists'
                  | 'workflow_changed'
                  | 'workflow_not_published'
                  | 'idempotency_key_reused'
                  | 'approval_already_decided'
                  | 'run_already_terminal'
                  | 'run_not_finished'
                  | 'bulk_action_active'
                  | 'bulk_count_changed'
                  | 'retention_unavailable'
                  | 'feature_disabled'
                  | 'rate_limited'
                  | 'queue_full'
                  | 'range_too_large'
                  | 'compile_failed'
                  | 'compile_upstream_failed'
                  | 'secrets_unavailable'
                  | 'secret_missing'
                  | 'webhook_signature_missing'
                  | 'webhook_signature_invalid'
                  | 'database_unavailable'
                  | 'database_busy'
                  | 'draining'
                  | 'internal_error';
                details?: {
                  code: string;
                  message: string;
                  path: string;
                }[];
                message: string;
              };
            };
          };
        };
      };
    };
    delete?: never;
    options?: never;
    head?: never;
    patch?: never;
    trace?: never;
  };
  '/approvals': {
    parameters: {
      query?: never;
      header?: never;
      path?: never;
      cookie?: never;
    };
    /** @description Without limit or cursor, the v1 list: at most 200, pending oldest first, the rest newest first. With either, { approvals, next_cursor } keyset paged in the same order with nothing cut off; a cursor works only with the status it came from. */
    get: {
      parameters: {
        query?: {
          /** @description The previous page's next_cursor, with the same status; opaque */
          cursor?: string;
          /** @description Rows per page, 1 to 200; asks for the paged reply */
          limit?: string;
          status?: 'pending' | 'approved' | 'rejected' | 'closed';
        };
        header?: never;
        path?: never;
        cookie?: never;
      };
      requestBody?: never;
      responses: {
        /** @description Default Response */
        200: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json':
              | {
                  comment?: string;
                  /** Format: date-time */
                  created_at: string;
                  decided_at: string | null;
                  decided_by: string | null;
                  decided_by_user_id?: string;
                  /** @enum {string} */
                  decided_role?: 'owner' | 'admin' | 'editor' | 'approver' | 'viewer';
                  /** @enum {string} */
                  decided_via?: 'api_key' | 'session';
                  id: string;
                  message: string;
                  node_id: string;
                  run_id: string;
                  /** @enum {string} */
                  status: 'pending' | 'approved' | 'rejected' | 'closed';
                  step_seq: number;
                  workflow_id: string;
                }[]
              | {
                  approvals: {
                    comment?: string;
                    /** Format: date-time */
                    created_at: string;
                    decided_at: string | null;
                    decided_by: string | null;
                    decided_by_user_id?: string;
                    /** @enum {string} */
                    decided_role?: 'owner' | 'admin' | 'editor' | 'approver' | 'viewer';
                    /** @enum {string} */
                    decided_via?: 'api_key' | 'session';
                    id: string;
                    message: string;
                    node_id: string;
                    run_id: string;
                    /** @enum {string} */
                    status: 'pending' | 'approved' | 'rejected' | 'closed';
                    step_seq: number;
                    workflow_id: string;
                  }[];
                  /** @description Pass back as cursor; null on the last page */
                  next_cursor: string | null;
                };
          };
        };
        /** @description Default Response */
        400: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              error: {
                /** @enum {string} */
                code:
                  | 'unauthorized'
                  | 'forbidden'
                  | 'webhook_secret_missing'
                  | 'webhook_secret_invalid'
                  | 'not_found'
                  | 'invalid_request'
                  | 'payload_too_large'
                  | 'unsupported_media_type'
                  | 'invalid_trigger_type'
                  | 'missing_trigger_config'
                  | 'unknown_trigger_config'
                  | 'invalid_cron'
                  | 'dangling_entry'
                  | 'duplicate_node_id'
                  | 'invalid_node_type'
                  | 'missing_required_param'
                  | 'unknown_param'
                  | 'invalid_param_type'
                  | 'invalid_enum_value'
                  | 'invalid_output_schema'
                  | 'invalid_edge'
                  | 'dangling_reference'
                  | 'invalid_template'
                  | 'invalid_secret_ref'
                  | 'invalid_usage'
                  | 'invalid_input_schema'
                  | 'workflow_already_exists'
                  | 'workflow_changed'
                  | 'workflow_not_published'
                  | 'idempotency_key_reused'
                  | 'approval_already_decided'
                  | 'run_already_terminal'
                  | 'run_not_finished'
                  | 'bulk_action_active'
                  | 'bulk_count_changed'
                  | 'retention_unavailable'
                  | 'feature_disabled'
                  | 'rate_limited'
                  | 'queue_full'
                  | 'range_too_large'
                  | 'compile_failed'
                  | 'compile_upstream_failed'
                  | 'secrets_unavailable'
                  | 'secret_missing'
                  | 'webhook_signature_missing'
                  | 'webhook_signature_invalid'
                  | 'database_unavailable'
                  | 'database_busy'
                  | 'draining'
                  | 'internal_error';
                details?: {
                  code: string;
                  message: string;
                  path: string;
                }[];
                message: string;
              };
            };
          };
        };
        /** @description Default Response */
        401: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              error: {
                /** @enum {string} */
                code:
                  | 'unauthorized'
                  | 'forbidden'
                  | 'webhook_secret_missing'
                  | 'webhook_secret_invalid'
                  | 'not_found'
                  | 'invalid_request'
                  | 'payload_too_large'
                  | 'unsupported_media_type'
                  | 'invalid_trigger_type'
                  | 'missing_trigger_config'
                  | 'unknown_trigger_config'
                  | 'invalid_cron'
                  | 'dangling_entry'
                  | 'duplicate_node_id'
                  | 'invalid_node_type'
                  | 'missing_required_param'
                  | 'unknown_param'
                  | 'invalid_param_type'
                  | 'invalid_enum_value'
                  | 'invalid_output_schema'
                  | 'invalid_edge'
                  | 'dangling_reference'
                  | 'invalid_template'
                  | 'invalid_secret_ref'
                  | 'invalid_usage'
                  | 'invalid_input_schema'
                  | 'workflow_already_exists'
                  | 'workflow_changed'
                  | 'workflow_not_published'
                  | 'idempotency_key_reused'
                  | 'approval_already_decided'
                  | 'run_already_terminal'
                  | 'run_not_finished'
                  | 'bulk_action_active'
                  | 'bulk_count_changed'
                  | 'retention_unavailable'
                  | 'feature_disabled'
                  | 'rate_limited'
                  | 'queue_full'
                  | 'range_too_large'
                  | 'compile_failed'
                  | 'compile_upstream_failed'
                  | 'secrets_unavailable'
                  | 'secret_missing'
                  | 'webhook_signature_missing'
                  | 'webhook_signature_invalid'
                  | 'database_unavailable'
                  | 'database_busy'
                  | 'draining'
                  | 'internal_error';
                details?: {
                  code: string;
                  message: string;
                  path: string;
                }[];
                message: string;
              };
            };
          };
        };
        /** @description Default Response */
        500: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              error: {
                /** @enum {string} */
                code:
                  | 'unauthorized'
                  | 'forbidden'
                  | 'webhook_secret_missing'
                  | 'webhook_secret_invalid'
                  | 'not_found'
                  | 'invalid_request'
                  | 'payload_too_large'
                  | 'unsupported_media_type'
                  | 'invalid_trigger_type'
                  | 'missing_trigger_config'
                  | 'unknown_trigger_config'
                  | 'invalid_cron'
                  | 'dangling_entry'
                  | 'duplicate_node_id'
                  | 'invalid_node_type'
                  | 'missing_required_param'
                  | 'unknown_param'
                  | 'invalid_param_type'
                  | 'invalid_enum_value'
                  | 'invalid_output_schema'
                  | 'invalid_edge'
                  | 'dangling_reference'
                  | 'invalid_template'
                  | 'invalid_secret_ref'
                  | 'invalid_usage'
                  | 'invalid_input_schema'
                  | 'workflow_already_exists'
                  | 'workflow_changed'
                  | 'workflow_not_published'
                  | 'idempotency_key_reused'
                  | 'approval_already_decided'
                  | 'run_already_terminal'
                  | 'run_not_finished'
                  | 'bulk_action_active'
                  | 'bulk_count_changed'
                  | 'retention_unavailable'
                  | 'feature_disabled'
                  | 'rate_limited'
                  | 'queue_full'
                  | 'range_too_large'
                  | 'compile_failed'
                  | 'compile_upstream_failed'
                  | 'secrets_unavailable'
                  | 'secret_missing'
                  | 'webhook_signature_missing'
                  | 'webhook_signature_invalid'
                  | 'database_unavailable'
                  | 'database_busy'
                  | 'draining'
                  | 'internal_error';
                details?: {
                  code: string;
                  message: string;
                  path: string;
                }[];
                message: string;
              };
            };
          };
        };
        /** @description Default Response */
        503: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              error: {
                /** @enum {string} */
                code:
                  | 'unauthorized'
                  | 'forbidden'
                  | 'webhook_secret_missing'
                  | 'webhook_secret_invalid'
                  | 'not_found'
                  | 'invalid_request'
                  | 'payload_too_large'
                  | 'unsupported_media_type'
                  | 'invalid_trigger_type'
                  | 'missing_trigger_config'
                  | 'unknown_trigger_config'
                  | 'invalid_cron'
                  | 'dangling_entry'
                  | 'duplicate_node_id'
                  | 'invalid_node_type'
                  | 'missing_required_param'
                  | 'unknown_param'
                  | 'invalid_param_type'
                  | 'invalid_enum_value'
                  | 'invalid_output_schema'
                  | 'invalid_edge'
                  | 'dangling_reference'
                  | 'invalid_template'
                  | 'invalid_secret_ref'
                  | 'invalid_usage'
                  | 'invalid_input_schema'
                  | 'workflow_already_exists'
                  | 'workflow_changed'
                  | 'workflow_not_published'
                  | 'idempotency_key_reused'
                  | 'approval_already_decided'
                  | 'run_already_terminal'
                  | 'run_not_finished'
                  | 'bulk_action_active'
                  | 'bulk_count_changed'
                  | 'retention_unavailable'
                  | 'feature_disabled'
                  | 'rate_limited'
                  | 'queue_full'
                  | 'range_too_large'
                  | 'compile_failed'
                  | 'compile_upstream_failed'
                  | 'secrets_unavailable'
                  | 'secret_missing'
                  | 'webhook_signature_missing'
                  | 'webhook_signature_invalid'
                  | 'database_unavailable'
                  | 'database_busy'
                  | 'draining'
                  | 'internal_error';
                details?: {
                  code: string;
                  message: string;
                  path: string;
                }[];
                message: string;
              };
            };
          };
        };
      };
    };
    put?: never;
    post?: never;
    delete?: never;
    options?: never;
    head?: never;
    patch?: never;
    trace?: never;
  };
  '/approvals/{approvalId}': {
    parameters: {
      query?: never;
      header?: never;
      path?: never;
      cookie?: never;
    };
    get: {
      parameters: {
        query?: never;
        header?: never;
        path: {
          approvalId: string;
        };
        cookie?: never;
      };
      requestBody?: never;
      responses: {
        /** @description Default Response */
        200: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              comment?: string;
              /** Format: date-time */
              created_at: string;
              decided_at: string | null;
              decided_by: string | null;
              decided_by_user_id?: string;
              /** @enum {string} */
              decided_role?: 'owner' | 'admin' | 'editor' | 'approver' | 'viewer';
              /** @enum {string} */
              decided_via?: 'api_key' | 'session';
              id: string;
              message: string;
              node_id: string;
              run_id: string;
              /** @enum {string} */
              status: 'pending' | 'approved' | 'rejected' | 'closed';
              step_seq: number;
              workflow_id: string;
            };
          };
        };
        /** @description Default Response */
        400: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              error: {
                /** @enum {string} */
                code:
                  | 'unauthorized'
                  | 'forbidden'
                  | 'webhook_secret_missing'
                  | 'webhook_secret_invalid'
                  | 'not_found'
                  | 'invalid_request'
                  | 'payload_too_large'
                  | 'unsupported_media_type'
                  | 'invalid_trigger_type'
                  | 'missing_trigger_config'
                  | 'unknown_trigger_config'
                  | 'invalid_cron'
                  | 'dangling_entry'
                  | 'duplicate_node_id'
                  | 'invalid_node_type'
                  | 'missing_required_param'
                  | 'unknown_param'
                  | 'invalid_param_type'
                  | 'invalid_enum_value'
                  | 'invalid_output_schema'
                  | 'invalid_edge'
                  | 'dangling_reference'
                  | 'invalid_template'
                  | 'invalid_secret_ref'
                  | 'invalid_usage'
                  | 'invalid_input_schema'
                  | 'workflow_already_exists'
                  | 'workflow_changed'
                  | 'workflow_not_published'
                  | 'idempotency_key_reused'
                  | 'approval_already_decided'
                  | 'run_already_terminal'
                  | 'run_not_finished'
                  | 'bulk_action_active'
                  | 'bulk_count_changed'
                  | 'retention_unavailable'
                  | 'feature_disabled'
                  | 'rate_limited'
                  | 'queue_full'
                  | 'range_too_large'
                  | 'compile_failed'
                  | 'compile_upstream_failed'
                  | 'secrets_unavailable'
                  | 'secret_missing'
                  | 'webhook_signature_missing'
                  | 'webhook_signature_invalid'
                  | 'database_unavailable'
                  | 'database_busy'
                  | 'draining'
                  | 'internal_error';
                details?: {
                  code: string;
                  message: string;
                  path: string;
                }[];
                message: string;
              };
            };
          };
        };
        /** @description Default Response */
        401: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              error: {
                /** @enum {string} */
                code:
                  | 'unauthorized'
                  | 'forbidden'
                  | 'webhook_secret_missing'
                  | 'webhook_secret_invalid'
                  | 'not_found'
                  | 'invalid_request'
                  | 'payload_too_large'
                  | 'unsupported_media_type'
                  | 'invalid_trigger_type'
                  | 'missing_trigger_config'
                  | 'unknown_trigger_config'
                  | 'invalid_cron'
                  | 'dangling_entry'
                  | 'duplicate_node_id'
                  | 'invalid_node_type'
                  | 'missing_required_param'
                  | 'unknown_param'
                  | 'invalid_param_type'
                  | 'invalid_enum_value'
                  | 'invalid_output_schema'
                  | 'invalid_edge'
                  | 'dangling_reference'
                  | 'invalid_template'
                  | 'invalid_secret_ref'
                  | 'invalid_usage'
                  | 'invalid_input_schema'
                  | 'workflow_already_exists'
                  | 'workflow_changed'
                  | 'workflow_not_published'
                  | 'idempotency_key_reused'
                  | 'approval_already_decided'
                  | 'run_already_terminal'
                  | 'run_not_finished'
                  | 'bulk_action_active'
                  | 'bulk_count_changed'
                  | 'retention_unavailable'
                  | 'feature_disabled'
                  | 'rate_limited'
                  | 'queue_full'
                  | 'range_too_large'
                  | 'compile_failed'
                  | 'compile_upstream_failed'
                  | 'secrets_unavailable'
                  | 'secret_missing'
                  | 'webhook_signature_missing'
                  | 'webhook_signature_invalid'
                  | 'database_unavailable'
                  | 'database_busy'
                  | 'draining'
                  | 'internal_error';
                details?: {
                  code: string;
                  message: string;
                  path: string;
                }[];
                message: string;
              };
            };
          };
        };
        /** @description Default Response */
        404: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              error: {
                /** @enum {string} */
                code:
                  | 'unauthorized'
                  | 'forbidden'
                  | 'webhook_secret_missing'
                  | 'webhook_secret_invalid'
                  | 'not_found'
                  | 'invalid_request'
                  | 'payload_too_large'
                  | 'unsupported_media_type'
                  | 'invalid_trigger_type'
                  | 'missing_trigger_config'
                  | 'unknown_trigger_config'
                  | 'invalid_cron'
                  | 'dangling_entry'
                  | 'duplicate_node_id'
                  | 'invalid_node_type'
                  | 'missing_required_param'
                  | 'unknown_param'
                  | 'invalid_param_type'
                  | 'invalid_enum_value'
                  | 'invalid_output_schema'
                  | 'invalid_edge'
                  | 'dangling_reference'
                  | 'invalid_template'
                  | 'invalid_secret_ref'
                  | 'invalid_usage'
                  | 'invalid_input_schema'
                  | 'workflow_already_exists'
                  | 'workflow_changed'
                  | 'workflow_not_published'
                  | 'idempotency_key_reused'
                  | 'approval_already_decided'
                  | 'run_already_terminal'
                  | 'run_not_finished'
                  | 'bulk_action_active'
                  | 'bulk_count_changed'
                  | 'retention_unavailable'
                  | 'feature_disabled'
                  | 'rate_limited'
                  | 'queue_full'
                  | 'range_too_large'
                  | 'compile_failed'
                  | 'compile_upstream_failed'
                  | 'secrets_unavailable'
                  | 'secret_missing'
                  | 'webhook_signature_missing'
                  | 'webhook_signature_invalid'
                  | 'database_unavailable'
                  | 'database_busy'
                  | 'draining'
                  | 'internal_error';
                details?: {
                  code: string;
                  message: string;
                  path: string;
                }[];
                message: string;
              };
            };
          };
        };
        /** @description Default Response */
        500: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              error: {
                /** @enum {string} */
                code:
                  | 'unauthorized'
                  | 'forbidden'
                  | 'webhook_secret_missing'
                  | 'webhook_secret_invalid'
                  | 'not_found'
                  | 'invalid_request'
                  | 'payload_too_large'
                  | 'unsupported_media_type'
                  | 'invalid_trigger_type'
                  | 'missing_trigger_config'
                  | 'unknown_trigger_config'
                  | 'invalid_cron'
                  | 'dangling_entry'
                  | 'duplicate_node_id'
                  | 'invalid_node_type'
                  | 'missing_required_param'
                  | 'unknown_param'
                  | 'invalid_param_type'
                  | 'invalid_enum_value'
                  | 'invalid_output_schema'
                  | 'invalid_edge'
                  | 'dangling_reference'
                  | 'invalid_template'
                  | 'invalid_secret_ref'
                  | 'invalid_usage'
                  | 'invalid_input_schema'
                  | 'workflow_already_exists'
                  | 'workflow_changed'
                  | 'workflow_not_published'
                  | 'idempotency_key_reused'
                  | 'approval_already_decided'
                  | 'run_already_terminal'
                  | 'run_not_finished'
                  | 'bulk_action_active'
                  | 'bulk_count_changed'
                  | 'retention_unavailable'
                  | 'feature_disabled'
                  | 'rate_limited'
                  | 'queue_full'
                  | 'range_too_large'
                  | 'compile_failed'
                  | 'compile_upstream_failed'
                  | 'secrets_unavailable'
                  | 'secret_missing'
                  | 'webhook_signature_missing'
                  | 'webhook_signature_invalid'
                  | 'database_unavailable'
                  | 'database_busy'
                  | 'draining'
                  | 'internal_error';
                details?: {
                  code: string;
                  message: string;
                  path: string;
                }[];
                message: string;
              };
            };
          };
        };
        /** @description Default Response */
        503: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              error: {
                /** @enum {string} */
                code:
                  | 'unauthorized'
                  | 'forbidden'
                  | 'webhook_secret_missing'
                  | 'webhook_secret_invalid'
                  | 'not_found'
                  | 'invalid_request'
                  | 'payload_too_large'
                  | 'unsupported_media_type'
                  | 'invalid_trigger_type'
                  | 'missing_trigger_config'
                  | 'unknown_trigger_config'
                  | 'invalid_cron'
                  | 'dangling_entry'
                  | 'duplicate_node_id'
                  | 'invalid_node_type'
                  | 'missing_required_param'
                  | 'unknown_param'
                  | 'invalid_param_type'
                  | 'invalid_enum_value'
                  | 'invalid_output_schema'
                  | 'invalid_edge'
                  | 'dangling_reference'
                  | 'invalid_template'
                  | 'invalid_secret_ref'
                  | 'invalid_usage'
                  | 'invalid_input_schema'
                  | 'workflow_already_exists'
                  | 'workflow_changed'
                  | 'workflow_not_published'
                  | 'idempotency_key_reused'
                  | 'approval_already_decided'
                  | 'run_already_terminal'
                  | 'run_not_finished'
                  | 'bulk_action_active'
                  | 'bulk_count_changed'
                  | 'retention_unavailable'
                  | 'feature_disabled'
                  | 'rate_limited'
                  | 'queue_full'
                  | 'range_too_large'
                  | 'compile_failed'
                  | 'compile_upstream_failed'
                  | 'secrets_unavailable'
                  | 'secret_missing'
                  | 'webhook_signature_missing'
                  | 'webhook_signature_invalid'
                  | 'database_unavailable'
                  | 'database_busy'
                  | 'draining'
                  | 'internal_error';
                details?: {
                  code: string;
                  message: string;
                  path: string;
                }[];
                message: string;
              };
            };
          };
        };
      };
    };
    put?: never;
    post?: never;
    delete?: never;
    options?: never;
    head?: never;
    patch?: never;
    trace?: never;
  };
  '/approvals/{approvalId}/approve': {
    parameters: {
      query?: never;
      header?: never;
      path?: never;
      cookie?: never;
    };
    get?: never;
    put?: never;
    post: {
      parameters: {
        query?: never;
        header?: never;
        path: {
          approvalId: string;
        };
        cookie?: never;
      };
      requestBody: {
        content: {
          'application/json': {
            comment?: string;
          } | null;
        };
      };
      responses: {
        /** @description Default Response */
        200: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              comment?: string;
              /** Format: date-time */
              created_at: string;
              decided_at: string | null;
              decided_by: string | null;
              decided_by_user_id?: string;
              /** @enum {string} */
              decided_role?: 'owner' | 'admin' | 'editor' | 'approver' | 'viewer';
              /** @enum {string} */
              decided_via?: 'api_key' | 'session';
              id: string;
              message: string;
              node_id: string;
              run_id: string;
              /** @enum {string} */
              run_status:
                'queued' | 'running' | 'waiting_approval' | 'succeeded' | 'failed' | 'cancelled';
              /** @enum {string} */
              status: 'pending' | 'approved' | 'rejected' | 'closed';
              step_seq: number;
              workflow_id: string;
            };
          };
        };
        /** @description Default Response */
        400: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              error: {
                /** @enum {string} */
                code:
                  | 'unauthorized'
                  | 'forbidden'
                  | 'webhook_secret_missing'
                  | 'webhook_secret_invalid'
                  | 'not_found'
                  | 'invalid_request'
                  | 'payload_too_large'
                  | 'unsupported_media_type'
                  | 'invalid_trigger_type'
                  | 'missing_trigger_config'
                  | 'unknown_trigger_config'
                  | 'invalid_cron'
                  | 'dangling_entry'
                  | 'duplicate_node_id'
                  | 'invalid_node_type'
                  | 'missing_required_param'
                  | 'unknown_param'
                  | 'invalid_param_type'
                  | 'invalid_enum_value'
                  | 'invalid_output_schema'
                  | 'invalid_edge'
                  | 'dangling_reference'
                  | 'invalid_template'
                  | 'invalid_secret_ref'
                  | 'invalid_usage'
                  | 'invalid_input_schema'
                  | 'workflow_already_exists'
                  | 'workflow_changed'
                  | 'workflow_not_published'
                  | 'idempotency_key_reused'
                  | 'approval_already_decided'
                  | 'run_already_terminal'
                  | 'run_not_finished'
                  | 'bulk_action_active'
                  | 'bulk_count_changed'
                  | 'retention_unavailable'
                  | 'feature_disabled'
                  | 'rate_limited'
                  | 'queue_full'
                  | 'range_too_large'
                  | 'compile_failed'
                  | 'compile_upstream_failed'
                  | 'secrets_unavailable'
                  | 'secret_missing'
                  | 'webhook_signature_missing'
                  | 'webhook_signature_invalid'
                  | 'database_unavailable'
                  | 'database_busy'
                  | 'draining'
                  | 'internal_error';
                details?: {
                  code: string;
                  message: string;
                  path: string;
                }[];
                message: string;
              };
            };
          };
        };
        /** @description Default Response */
        401: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              error: {
                /** @enum {string} */
                code:
                  | 'unauthorized'
                  | 'forbidden'
                  | 'webhook_secret_missing'
                  | 'webhook_secret_invalid'
                  | 'not_found'
                  | 'invalid_request'
                  | 'payload_too_large'
                  | 'unsupported_media_type'
                  | 'invalid_trigger_type'
                  | 'missing_trigger_config'
                  | 'unknown_trigger_config'
                  | 'invalid_cron'
                  | 'dangling_entry'
                  | 'duplicate_node_id'
                  | 'invalid_node_type'
                  | 'missing_required_param'
                  | 'unknown_param'
                  | 'invalid_param_type'
                  | 'invalid_enum_value'
                  | 'invalid_output_schema'
                  | 'invalid_edge'
                  | 'dangling_reference'
                  | 'invalid_template'
                  | 'invalid_secret_ref'
                  | 'invalid_usage'
                  | 'invalid_input_schema'
                  | 'workflow_already_exists'
                  | 'workflow_changed'
                  | 'workflow_not_published'
                  | 'idempotency_key_reused'
                  | 'approval_already_decided'
                  | 'run_already_terminal'
                  | 'run_not_finished'
                  | 'bulk_action_active'
                  | 'bulk_count_changed'
                  | 'retention_unavailable'
                  | 'feature_disabled'
                  | 'rate_limited'
                  | 'queue_full'
                  | 'range_too_large'
                  | 'compile_failed'
                  | 'compile_upstream_failed'
                  | 'secrets_unavailable'
                  | 'secret_missing'
                  | 'webhook_signature_missing'
                  | 'webhook_signature_invalid'
                  | 'database_unavailable'
                  | 'database_busy'
                  | 'draining'
                  | 'internal_error';
                details?: {
                  code: string;
                  message: string;
                  path: string;
                }[];
                message: string;
              };
            };
          };
        };
        /** @description Default Response */
        403: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              error: {
                /** @enum {string} */
                code:
                  | 'unauthorized'
                  | 'forbidden'
                  | 'webhook_secret_missing'
                  | 'webhook_secret_invalid'
                  | 'not_found'
                  | 'invalid_request'
                  | 'payload_too_large'
                  | 'unsupported_media_type'
                  | 'invalid_trigger_type'
                  | 'missing_trigger_config'
                  | 'unknown_trigger_config'
                  | 'invalid_cron'
                  | 'dangling_entry'
                  | 'duplicate_node_id'
                  | 'invalid_node_type'
                  | 'missing_required_param'
                  | 'unknown_param'
                  | 'invalid_param_type'
                  | 'invalid_enum_value'
                  | 'invalid_output_schema'
                  | 'invalid_edge'
                  | 'dangling_reference'
                  | 'invalid_template'
                  | 'invalid_secret_ref'
                  | 'invalid_usage'
                  | 'invalid_input_schema'
                  | 'workflow_already_exists'
                  | 'workflow_changed'
                  | 'workflow_not_published'
                  | 'idempotency_key_reused'
                  | 'approval_already_decided'
                  | 'run_already_terminal'
                  | 'run_not_finished'
                  | 'bulk_action_active'
                  | 'bulk_count_changed'
                  | 'retention_unavailable'
                  | 'feature_disabled'
                  | 'rate_limited'
                  | 'queue_full'
                  | 'range_too_large'
                  | 'compile_failed'
                  | 'compile_upstream_failed'
                  | 'secrets_unavailable'
                  | 'secret_missing'
                  | 'webhook_signature_missing'
                  | 'webhook_signature_invalid'
                  | 'database_unavailable'
                  | 'database_busy'
                  | 'draining'
                  | 'internal_error';
                details?: {
                  code: string;
                  message: string;
                  path: string;
                }[];
                message: string;
              };
            };
          };
        };
        /** @description Default Response */
        404: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              error: {
                /** @enum {string} */
                code:
                  | 'unauthorized'
                  | 'forbidden'
                  | 'webhook_secret_missing'
                  | 'webhook_secret_invalid'
                  | 'not_found'
                  | 'invalid_request'
                  | 'payload_too_large'
                  | 'unsupported_media_type'
                  | 'invalid_trigger_type'
                  | 'missing_trigger_config'
                  | 'unknown_trigger_config'
                  | 'invalid_cron'
                  | 'dangling_entry'
                  | 'duplicate_node_id'
                  | 'invalid_node_type'
                  | 'missing_required_param'
                  | 'unknown_param'
                  | 'invalid_param_type'
                  | 'invalid_enum_value'
                  | 'invalid_output_schema'
                  | 'invalid_edge'
                  | 'dangling_reference'
                  | 'invalid_template'
                  | 'invalid_secret_ref'
                  | 'invalid_usage'
                  | 'invalid_input_schema'
                  | 'workflow_already_exists'
                  | 'workflow_changed'
                  | 'workflow_not_published'
                  | 'idempotency_key_reused'
                  | 'approval_already_decided'
                  | 'run_already_terminal'
                  | 'run_not_finished'
                  | 'bulk_action_active'
                  | 'bulk_count_changed'
                  | 'retention_unavailable'
                  | 'feature_disabled'
                  | 'rate_limited'
                  | 'queue_full'
                  | 'range_too_large'
                  | 'compile_failed'
                  | 'compile_upstream_failed'
                  | 'secrets_unavailable'
                  | 'secret_missing'
                  | 'webhook_signature_missing'
                  | 'webhook_signature_invalid'
                  | 'database_unavailable'
                  | 'database_busy'
                  | 'draining'
                  | 'internal_error';
                details?: {
                  code: string;
                  message: string;
                  path: string;
                }[];
                message: string;
              };
            };
          };
        };
        /** @description Default Response */
        409: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              error: {
                /** @enum {string} */
                code:
                  | 'unauthorized'
                  | 'forbidden'
                  | 'webhook_secret_missing'
                  | 'webhook_secret_invalid'
                  | 'not_found'
                  | 'invalid_request'
                  | 'payload_too_large'
                  | 'unsupported_media_type'
                  | 'invalid_trigger_type'
                  | 'missing_trigger_config'
                  | 'unknown_trigger_config'
                  | 'invalid_cron'
                  | 'dangling_entry'
                  | 'duplicate_node_id'
                  | 'invalid_node_type'
                  | 'missing_required_param'
                  | 'unknown_param'
                  | 'invalid_param_type'
                  | 'invalid_enum_value'
                  | 'invalid_output_schema'
                  | 'invalid_edge'
                  | 'dangling_reference'
                  | 'invalid_template'
                  | 'invalid_secret_ref'
                  | 'invalid_usage'
                  | 'invalid_input_schema'
                  | 'workflow_already_exists'
                  | 'workflow_changed'
                  | 'workflow_not_published'
                  | 'idempotency_key_reused'
                  | 'approval_already_decided'
                  | 'run_already_terminal'
                  | 'run_not_finished'
                  | 'bulk_action_active'
                  | 'bulk_count_changed'
                  | 'retention_unavailable'
                  | 'feature_disabled'
                  | 'rate_limited'
                  | 'queue_full'
                  | 'range_too_large'
                  | 'compile_failed'
                  | 'compile_upstream_failed'
                  | 'secrets_unavailable'
                  | 'secret_missing'
                  | 'webhook_signature_missing'
                  | 'webhook_signature_invalid'
                  | 'database_unavailable'
                  | 'database_busy'
                  | 'draining'
                  | 'internal_error';
                details?: {
                  code: string;
                  message: string;
                  path: string;
                }[];
                message: string;
              };
            };
          };
        };
        /** @description Default Response */
        415: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              error: {
                /** @enum {string} */
                code:
                  | 'unauthorized'
                  | 'forbidden'
                  | 'webhook_secret_missing'
                  | 'webhook_secret_invalid'
                  | 'not_found'
                  | 'invalid_request'
                  | 'payload_too_large'
                  | 'unsupported_media_type'
                  | 'invalid_trigger_type'
                  | 'missing_trigger_config'
                  | 'unknown_trigger_config'
                  | 'invalid_cron'
                  | 'dangling_entry'
                  | 'duplicate_node_id'
                  | 'invalid_node_type'
                  | 'missing_required_param'
                  | 'unknown_param'
                  | 'invalid_param_type'
                  | 'invalid_enum_value'
                  | 'invalid_output_schema'
                  | 'invalid_edge'
                  | 'dangling_reference'
                  | 'invalid_template'
                  | 'invalid_secret_ref'
                  | 'invalid_usage'
                  | 'invalid_input_schema'
                  | 'workflow_already_exists'
                  | 'workflow_changed'
                  | 'workflow_not_published'
                  | 'idempotency_key_reused'
                  | 'approval_already_decided'
                  | 'run_already_terminal'
                  | 'run_not_finished'
                  | 'bulk_action_active'
                  | 'bulk_count_changed'
                  | 'retention_unavailable'
                  | 'feature_disabled'
                  | 'rate_limited'
                  | 'queue_full'
                  | 'range_too_large'
                  | 'compile_failed'
                  | 'compile_upstream_failed'
                  | 'secrets_unavailable'
                  | 'secret_missing'
                  | 'webhook_signature_missing'
                  | 'webhook_signature_invalid'
                  | 'database_unavailable'
                  | 'database_busy'
                  | 'draining'
                  | 'internal_error';
                details?: {
                  code: string;
                  message: string;
                  path: string;
                }[];
                message: string;
              };
            };
          };
        };
        /** @description Default Response */
        500: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              error: {
                /** @enum {string} */
                code:
                  | 'unauthorized'
                  | 'forbidden'
                  | 'webhook_secret_missing'
                  | 'webhook_secret_invalid'
                  | 'not_found'
                  | 'invalid_request'
                  | 'payload_too_large'
                  | 'unsupported_media_type'
                  | 'invalid_trigger_type'
                  | 'missing_trigger_config'
                  | 'unknown_trigger_config'
                  | 'invalid_cron'
                  | 'dangling_entry'
                  | 'duplicate_node_id'
                  | 'invalid_node_type'
                  | 'missing_required_param'
                  | 'unknown_param'
                  | 'invalid_param_type'
                  | 'invalid_enum_value'
                  | 'invalid_output_schema'
                  | 'invalid_edge'
                  | 'dangling_reference'
                  | 'invalid_template'
                  | 'invalid_secret_ref'
                  | 'invalid_usage'
                  | 'invalid_input_schema'
                  | 'workflow_already_exists'
                  | 'workflow_changed'
                  | 'workflow_not_published'
                  | 'idempotency_key_reused'
                  | 'approval_already_decided'
                  | 'run_already_terminal'
                  | 'run_not_finished'
                  | 'bulk_action_active'
                  | 'bulk_count_changed'
                  | 'retention_unavailable'
                  | 'feature_disabled'
                  | 'rate_limited'
                  | 'queue_full'
                  | 'range_too_large'
                  | 'compile_failed'
                  | 'compile_upstream_failed'
                  | 'secrets_unavailable'
                  | 'secret_missing'
                  | 'webhook_signature_missing'
                  | 'webhook_signature_invalid'
                  | 'database_unavailable'
                  | 'database_busy'
                  | 'draining'
                  | 'internal_error';
                details?: {
                  code: string;
                  message: string;
                  path: string;
                }[];
                message: string;
              };
            };
          };
        };
        /** @description Default Response */
        503: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              error: {
                /** @enum {string} */
                code:
                  | 'unauthorized'
                  | 'forbidden'
                  | 'webhook_secret_missing'
                  | 'webhook_secret_invalid'
                  | 'not_found'
                  | 'invalid_request'
                  | 'payload_too_large'
                  | 'unsupported_media_type'
                  | 'invalid_trigger_type'
                  | 'missing_trigger_config'
                  | 'unknown_trigger_config'
                  | 'invalid_cron'
                  | 'dangling_entry'
                  | 'duplicate_node_id'
                  | 'invalid_node_type'
                  | 'missing_required_param'
                  | 'unknown_param'
                  | 'invalid_param_type'
                  | 'invalid_enum_value'
                  | 'invalid_output_schema'
                  | 'invalid_edge'
                  | 'dangling_reference'
                  | 'invalid_template'
                  | 'invalid_secret_ref'
                  | 'invalid_usage'
                  | 'invalid_input_schema'
                  | 'workflow_already_exists'
                  | 'workflow_changed'
                  | 'workflow_not_published'
                  | 'idempotency_key_reused'
                  | 'approval_already_decided'
                  | 'run_already_terminal'
                  | 'run_not_finished'
                  | 'bulk_action_active'
                  | 'bulk_count_changed'
                  | 'retention_unavailable'
                  | 'feature_disabled'
                  | 'rate_limited'
                  | 'queue_full'
                  | 'range_too_large'
                  | 'compile_failed'
                  | 'compile_upstream_failed'
                  | 'secrets_unavailable'
                  | 'secret_missing'
                  | 'webhook_signature_missing'
                  | 'webhook_signature_invalid'
                  | 'database_unavailable'
                  | 'database_busy'
                  | 'draining'
                  | 'internal_error';
                details?: {
                  code: string;
                  message: string;
                  path: string;
                }[];
                message: string;
              };
            };
          };
        };
      };
    };
    delete?: never;
    options?: never;
    head?: never;
    patch?: never;
    trace?: never;
  };
  '/approvals/{approvalId}/reject': {
    parameters: {
      query?: never;
      header?: never;
      path?: never;
      cookie?: never;
    };
    get?: never;
    put?: never;
    post: {
      parameters: {
        query?: never;
        header?: never;
        path: {
          approvalId: string;
        };
        cookie?: never;
      };
      requestBody: {
        content: {
          'application/json': {
            comment?: string;
          } | null;
        };
      };
      responses: {
        /** @description Default Response */
        200: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              comment?: string;
              /** Format: date-time */
              created_at: string;
              decided_at: string | null;
              decided_by: string | null;
              decided_by_user_id?: string;
              /** @enum {string} */
              decided_role?: 'owner' | 'admin' | 'editor' | 'approver' | 'viewer';
              /** @enum {string} */
              decided_via?: 'api_key' | 'session';
              id: string;
              message: string;
              node_id: string;
              run_id: string;
              /** @enum {string} */
              run_status:
                'queued' | 'running' | 'waiting_approval' | 'succeeded' | 'failed' | 'cancelled';
              /** @enum {string} */
              status: 'pending' | 'approved' | 'rejected' | 'closed';
              step_seq: number;
              workflow_id: string;
            };
          };
        };
        /** @description Default Response */
        400: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              error: {
                /** @enum {string} */
                code:
                  | 'unauthorized'
                  | 'forbidden'
                  | 'webhook_secret_missing'
                  | 'webhook_secret_invalid'
                  | 'not_found'
                  | 'invalid_request'
                  | 'payload_too_large'
                  | 'unsupported_media_type'
                  | 'invalid_trigger_type'
                  | 'missing_trigger_config'
                  | 'unknown_trigger_config'
                  | 'invalid_cron'
                  | 'dangling_entry'
                  | 'duplicate_node_id'
                  | 'invalid_node_type'
                  | 'missing_required_param'
                  | 'unknown_param'
                  | 'invalid_param_type'
                  | 'invalid_enum_value'
                  | 'invalid_output_schema'
                  | 'invalid_edge'
                  | 'dangling_reference'
                  | 'invalid_template'
                  | 'invalid_secret_ref'
                  | 'invalid_usage'
                  | 'invalid_input_schema'
                  | 'workflow_already_exists'
                  | 'workflow_changed'
                  | 'workflow_not_published'
                  | 'idempotency_key_reused'
                  | 'approval_already_decided'
                  | 'run_already_terminal'
                  | 'run_not_finished'
                  | 'bulk_action_active'
                  | 'bulk_count_changed'
                  | 'retention_unavailable'
                  | 'feature_disabled'
                  | 'rate_limited'
                  | 'queue_full'
                  | 'range_too_large'
                  | 'compile_failed'
                  | 'compile_upstream_failed'
                  | 'secrets_unavailable'
                  | 'secret_missing'
                  | 'webhook_signature_missing'
                  | 'webhook_signature_invalid'
                  | 'database_unavailable'
                  | 'database_busy'
                  | 'draining'
                  | 'internal_error';
                details?: {
                  code: string;
                  message: string;
                  path: string;
                }[];
                message: string;
              };
            };
          };
        };
        /** @description Default Response */
        401: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              error: {
                /** @enum {string} */
                code:
                  | 'unauthorized'
                  | 'forbidden'
                  | 'webhook_secret_missing'
                  | 'webhook_secret_invalid'
                  | 'not_found'
                  | 'invalid_request'
                  | 'payload_too_large'
                  | 'unsupported_media_type'
                  | 'invalid_trigger_type'
                  | 'missing_trigger_config'
                  | 'unknown_trigger_config'
                  | 'invalid_cron'
                  | 'dangling_entry'
                  | 'duplicate_node_id'
                  | 'invalid_node_type'
                  | 'missing_required_param'
                  | 'unknown_param'
                  | 'invalid_param_type'
                  | 'invalid_enum_value'
                  | 'invalid_output_schema'
                  | 'invalid_edge'
                  | 'dangling_reference'
                  | 'invalid_template'
                  | 'invalid_secret_ref'
                  | 'invalid_usage'
                  | 'invalid_input_schema'
                  | 'workflow_already_exists'
                  | 'workflow_changed'
                  | 'workflow_not_published'
                  | 'idempotency_key_reused'
                  | 'approval_already_decided'
                  | 'run_already_terminal'
                  | 'run_not_finished'
                  | 'bulk_action_active'
                  | 'bulk_count_changed'
                  | 'retention_unavailable'
                  | 'feature_disabled'
                  | 'rate_limited'
                  | 'queue_full'
                  | 'range_too_large'
                  | 'compile_failed'
                  | 'compile_upstream_failed'
                  | 'secrets_unavailable'
                  | 'secret_missing'
                  | 'webhook_signature_missing'
                  | 'webhook_signature_invalid'
                  | 'database_unavailable'
                  | 'database_busy'
                  | 'draining'
                  | 'internal_error';
                details?: {
                  code: string;
                  message: string;
                  path: string;
                }[];
                message: string;
              };
            };
          };
        };
        /** @description Default Response */
        403: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              error: {
                /** @enum {string} */
                code:
                  | 'unauthorized'
                  | 'forbidden'
                  | 'webhook_secret_missing'
                  | 'webhook_secret_invalid'
                  | 'not_found'
                  | 'invalid_request'
                  | 'payload_too_large'
                  | 'unsupported_media_type'
                  | 'invalid_trigger_type'
                  | 'missing_trigger_config'
                  | 'unknown_trigger_config'
                  | 'invalid_cron'
                  | 'dangling_entry'
                  | 'duplicate_node_id'
                  | 'invalid_node_type'
                  | 'missing_required_param'
                  | 'unknown_param'
                  | 'invalid_param_type'
                  | 'invalid_enum_value'
                  | 'invalid_output_schema'
                  | 'invalid_edge'
                  | 'dangling_reference'
                  | 'invalid_template'
                  | 'invalid_secret_ref'
                  | 'invalid_usage'
                  | 'invalid_input_schema'
                  | 'workflow_already_exists'
                  | 'workflow_changed'
                  | 'workflow_not_published'
                  | 'idempotency_key_reused'
                  | 'approval_already_decided'
                  | 'run_already_terminal'
                  | 'run_not_finished'
                  | 'bulk_action_active'
                  | 'bulk_count_changed'
                  | 'retention_unavailable'
                  | 'feature_disabled'
                  | 'rate_limited'
                  | 'queue_full'
                  | 'range_too_large'
                  | 'compile_failed'
                  | 'compile_upstream_failed'
                  | 'secrets_unavailable'
                  | 'secret_missing'
                  | 'webhook_signature_missing'
                  | 'webhook_signature_invalid'
                  | 'database_unavailable'
                  | 'database_busy'
                  | 'draining'
                  | 'internal_error';
                details?: {
                  code: string;
                  message: string;
                  path: string;
                }[];
                message: string;
              };
            };
          };
        };
        /** @description Default Response */
        404: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              error: {
                /** @enum {string} */
                code:
                  | 'unauthorized'
                  | 'forbidden'
                  | 'webhook_secret_missing'
                  | 'webhook_secret_invalid'
                  | 'not_found'
                  | 'invalid_request'
                  | 'payload_too_large'
                  | 'unsupported_media_type'
                  | 'invalid_trigger_type'
                  | 'missing_trigger_config'
                  | 'unknown_trigger_config'
                  | 'invalid_cron'
                  | 'dangling_entry'
                  | 'duplicate_node_id'
                  | 'invalid_node_type'
                  | 'missing_required_param'
                  | 'unknown_param'
                  | 'invalid_param_type'
                  | 'invalid_enum_value'
                  | 'invalid_output_schema'
                  | 'invalid_edge'
                  | 'dangling_reference'
                  | 'invalid_template'
                  | 'invalid_secret_ref'
                  | 'invalid_usage'
                  | 'invalid_input_schema'
                  | 'workflow_already_exists'
                  | 'workflow_changed'
                  | 'workflow_not_published'
                  | 'idempotency_key_reused'
                  | 'approval_already_decided'
                  | 'run_already_terminal'
                  | 'run_not_finished'
                  | 'bulk_action_active'
                  | 'bulk_count_changed'
                  | 'retention_unavailable'
                  | 'feature_disabled'
                  | 'rate_limited'
                  | 'queue_full'
                  | 'range_too_large'
                  | 'compile_failed'
                  | 'compile_upstream_failed'
                  | 'secrets_unavailable'
                  | 'secret_missing'
                  | 'webhook_signature_missing'
                  | 'webhook_signature_invalid'
                  | 'database_unavailable'
                  | 'database_busy'
                  | 'draining'
                  | 'internal_error';
                details?: {
                  code: string;
                  message: string;
                  path: string;
                }[];
                message: string;
              };
            };
          };
        };
        /** @description Default Response */
        409: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              error: {
                /** @enum {string} */
                code:
                  | 'unauthorized'
                  | 'forbidden'
                  | 'webhook_secret_missing'
                  | 'webhook_secret_invalid'
                  | 'not_found'
                  | 'invalid_request'
                  | 'payload_too_large'
                  | 'unsupported_media_type'
                  | 'invalid_trigger_type'
                  | 'missing_trigger_config'
                  | 'unknown_trigger_config'
                  | 'invalid_cron'
                  | 'dangling_entry'
                  | 'duplicate_node_id'
                  | 'invalid_node_type'
                  | 'missing_required_param'
                  | 'unknown_param'
                  | 'invalid_param_type'
                  | 'invalid_enum_value'
                  | 'invalid_output_schema'
                  | 'invalid_edge'
                  | 'dangling_reference'
                  | 'invalid_template'
                  | 'invalid_secret_ref'
                  | 'invalid_usage'
                  | 'invalid_input_schema'
                  | 'workflow_already_exists'
                  | 'workflow_changed'
                  | 'workflow_not_published'
                  | 'idempotency_key_reused'
                  | 'approval_already_decided'
                  | 'run_already_terminal'
                  | 'run_not_finished'
                  | 'bulk_action_active'
                  | 'bulk_count_changed'
                  | 'retention_unavailable'
                  | 'feature_disabled'
                  | 'rate_limited'
                  | 'queue_full'
                  | 'range_too_large'
                  | 'compile_failed'
                  | 'compile_upstream_failed'
                  | 'secrets_unavailable'
                  | 'secret_missing'
                  | 'webhook_signature_missing'
                  | 'webhook_signature_invalid'
                  | 'database_unavailable'
                  | 'database_busy'
                  | 'draining'
                  | 'internal_error';
                details?: {
                  code: string;
                  message: string;
                  path: string;
                }[];
                message: string;
              };
            };
          };
        };
        /** @description Default Response */
        415: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              error: {
                /** @enum {string} */
                code:
                  | 'unauthorized'
                  | 'forbidden'
                  | 'webhook_secret_missing'
                  | 'webhook_secret_invalid'
                  | 'not_found'
                  | 'invalid_request'
                  | 'payload_too_large'
                  | 'unsupported_media_type'
                  | 'invalid_trigger_type'
                  | 'missing_trigger_config'
                  | 'unknown_trigger_config'
                  | 'invalid_cron'
                  | 'dangling_entry'
                  | 'duplicate_node_id'
                  | 'invalid_node_type'
                  | 'missing_required_param'
                  | 'unknown_param'
                  | 'invalid_param_type'
                  | 'invalid_enum_value'
                  | 'invalid_output_schema'
                  | 'invalid_edge'
                  | 'dangling_reference'
                  | 'invalid_template'
                  | 'invalid_secret_ref'
                  | 'invalid_usage'
                  | 'invalid_input_schema'
                  | 'workflow_already_exists'
                  | 'workflow_changed'
                  | 'workflow_not_published'
                  | 'idempotency_key_reused'
                  | 'approval_already_decided'
                  | 'run_already_terminal'
                  | 'run_not_finished'
                  | 'bulk_action_active'
                  | 'bulk_count_changed'
                  | 'retention_unavailable'
                  | 'feature_disabled'
                  | 'rate_limited'
                  | 'queue_full'
                  | 'range_too_large'
                  | 'compile_failed'
                  | 'compile_upstream_failed'
                  | 'secrets_unavailable'
                  | 'secret_missing'
                  | 'webhook_signature_missing'
                  | 'webhook_signature_invalid'
                  | 'database_unavailable'
                  | 'database_busy'
                  | 'draining'
                  | 'internal_error';
                details?: {
                  code: string;
                  message: string;
                  path: string;
                }[];
                message: string;
              };
            };
          };
        };
        /** @description Default Response */
        500: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              error: {
                /** @enum {string} */
                code:
                  | 'unauthorized'
                  | 'forbidden'
                  | 'webhook_secret_missing'
                  | 'webhook_secret_invalid'
                  | 'not_found'
                  | 'invalid_request'
                  | 'payload_too_large'
                  | 'unsupported_media_type'
                  | 'invalid_trigger_type'
                  | 'missing_trigger_config'
                  | 'unknown_trigger_config'
                  | 'invalid_cron'
                  | 'dangling_entry'
                  | 'duplicate_node_id'
                  | 'invalid_node_type'
                  | 'missing_required_param'
                  | 'unknown_param'
                  | 'invalid_param_type'
                  | 'invalid_enum_value'
                  | 'invalid_output_schema'
                  | 'invalid_edge'
                  | 'dangling_reference'
                  | 'invalid_template'
                  | 'invalid_secret_ref'
                  | 'invalid_usage'
                  | 'invalid_input_schema'
                  | 'workflow_already_exists'
                  | 'workflow_changed'
                  | 'workflow_not_published'
                  | 'idempotency_key_reused'
                  | 'approval_already_decided'
                  | 'run_already_terminal'
                  | 'run_not_finished'
                  | 'bulk_action_active'
                  | 'bulk_count_changed'
                  | 'retention_unavailable'
                  | 'feature_disabled'
                  | 'rate_limited'
                  | 'queue_full'
                  | 'range_too_large'
                  | 'compile_failed'
                  | 'compile_upstream_failed'
                  | 'secrets_unavailable'
                  | 'secret_missing'
                  | 'webhook_signature_missing'
                  | 'webhook_signature_invalid'
                  | 'database_unavailable'
                  | 'database_busy'
                  | 'draining'
                  | 'internal_error';
                details?: {
                  code: string;
                  message: string;
                  path: string;
                }[];
                message: string;
              };
            };
          };
        };
        /** @description Default Response */
        503: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              error: {
                /** @enum {string} */
                code:
                  | 'unauthorized'
                  | 'forbidden'
                  | 'webhook_secret_missing'
                  | 'webhook_secret_invalid'
                  | 'not_found'
                  | 'invalid_request'
                  | 'payload_too_large'
                  | 'unsupported_media_type'
                  | 'invalid_trigger_type'
                  | 'missing_trigger_config'
                  | 'unknown_trigger_config'
                  | 'invalid_cron'
                  | 'dangling_entry'
                  | 'duplicate_node_id'
                  | 'invalid_node_type'
                  | 'missing_required_param'
                  | 'unknown_param'
                  | 'invalid_param_type'
                  | 'invalid_enum_value'
                  | 'invalid_output_schema'
                  | 'invalid_edge'
                  | 'dangling_reference'
                  | 'invalid_template'
                  | 'invalid_secret_ref'
                  | 'invalid_usage'
                  | 'invalid_input_schema'
                  | 'workflow_already_exists'
                  | 'workflow_changed'
                  | 'workflow_not_published'
                  | 'idempotency_key_reused'
                  | 'approval_already_decided'
                  | 'run_already_terminal'
                  | 'run_not_finished'
                  | 'bulk_action_active'
                  | 'bulk_count_changed'
                  | 'retention_unavailable'
                  | 'feature_disabled'
                  | 'rate_limited'
                  | 'queue_full'
                  | 'range_too_large'
                  | 'compile_failed'
                  | 'compile_upstream_failed'
                  | 'secrets_unavailable'
                  | 'secret_missing'
                  | 'webhook_signature_missing'
                  | 'webhook_signature_invalid'
                  | 'database_unavailable'
                  | 'database_busy'
                  | 'draining'
                  | 'internal_error';
                details?: {
                  code: string;
                  message: string;
                  path: string;
                }[];
                message: string;
              };
            };
          };
        };
      };
    };
    delete?: never;
    options?: never;
    head?: never;
    patch?: never;
    trace?: never;
  };
  '/audit-events': {
    parameters: {
      query?: never;
      header?: never;
      path?: never;
      cookie?: never;
    };
    /** @description Audit events, newest first, filtered and paged by cursor. */
    get: {
      parameters: {
        query?: {
          /** @description Only events with this action, for example published */
          action?: string;
          /** @description Only events by this user or API key id */
          actorId?: string;
          /** @description Only events by this kind of actor */
          actorType?: 'user' | 'api_key' | 'demo_token' | 'system';
          /** @description Only events in this area */
          area?:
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
          /** @description Only events through this channel */
          channel?: 'console' | 'api' | 'cli' | 'scheduler' | 'system';
          /** @description The previous page's next_cursor, with the same filters; opaque */
          cursor?: string;
          /** @description Only events at or after this time */
          from?: string & (unknown & unknown);
          /** @description Rows per page, 1 to 200; default 50 */
          limit?: string;
          /** @description Only events with this outcome */
          outcome?: 'success' | 'failure' | 'denied';
          /** @description Only events on this target id */
          targetId?: string;
          /** @description Only events on this kind of target */
          targetType?: string;
          /** @description Only events before this time */
          to?: string & (unknown & unknown);
        };
        header?: never;
        path?: never;
        cookie?: never;
      };
      requestBody?: never;
      responses: {
        /** @description Default Response */
        200: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              /** @description Newest first */
              events: {
                action: string;
                /** @description The user or key id; null for the demo token or system */
                actor_id: string | null;
                /** @enum {string} */
                actor_type: 'user' | 'api_key' | 'demo_token' | 'system';
                /** @enum {string} */
                area:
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
                /** @enum {string} */
                channel: 'console' | 'api' | 'cli' | 'scheduler' | 'system';
                /** @description Increasing; opaque */
                id: string;
                /**
                 * Format: date-time
                 * @description UTC, with microseconds
                 */
                occurred_at: string;
                /** @enum {string} */
                outcome: 'success' | 'failure' | 'denied';
                request_id: string | null;
                /** @description True once the sealer has hashed it into the chain */
                sealed: boolean;
                summary: {
                  [key: string]: unknown;
                };
                target_id: string | null;
                target_type: string | null;
                trace_id: string | null;
              }[];
              /** @description Pass back as cursor; null on the last page */
              next_cursor: string | null;
            };
          };
        };
        /** @description Default Response */
        400: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              error: {
                /** @enum {string} */
                code:
                  | 'unauthorized'
                  | 'forbidden'
                  | 'webhook_secret_missing'
                  | 'webhook_secret_invalid'
                  | 'not_found'
                  | 'invalid_request'
                  | 'payload_too_large'
                  | 'unsupported_media_type'
                  | 'invalid_trigger_type'
                  | 'missing_trigger_config'
                  | 'unknown_trigger_config'
                  | 'invalid_cron'
                  | 'dangling_entry'
                  | 'duplicate_node_id'
                  | 'invalid_node_type'
                  | 'missing_required_param'
                  | 'unknown_param'
                  | 'invalid_param_type'
                  | 'invalid_enum_value'
                  | 'invalid_output_schema'
                  | 'invalid_edge'
                  | 'dangling_reference'
                  | 'invalid_template'
                  | 'invalid_secret_ref'
                  | 'invalid_usage'
                  | 'invalid_input_schema'
                  | 'workflow_already_exists'
                  | 'workflow_changed'
                  | 'workflow_not_published'
                  | 'idempotency_key_reused'
                  | 'approval_already_decided'
                  | 'run_already_terminal'
                  | 'run_not_finished'
                  | 'bulk_action_active'
                  | 'bulk_count_changed'
                  | 'retention_unavailable'
                  | 'feature_disabled'
                  | 'rate_limited'
                  | 'queue_full'
                  | 'range_too_large'
                  | 'compile_failed'
                  | 'compile_upstream_failed'
                  | 'secrets_unavailable'
                  | 'secret_missing'
                  | 'webhook_signature_missing'
                  | 'webhook_signature_invalid'
                  | 'database_unavailable'
                  | 'database_busy'
                  | 'draining'
                  | 'internal_error';
                details?: {
                  code: string;
                  message: string;
                  path: string;
                }[];
                message: string;
              };
            };
          };
        };
        /** @description Default Response */
        401: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              error: {
                /** @enum {string} */
                code:
                  | 'unauthorized'
                  | 'forbidden'
                  | 'webhook_secret_missing'
                  | 'webhook_secret_invalid'
                  | 'not_found'
                  | 'invalid_request'
                  | 'payload_too_large'
                  | 'unsupported_media_type'
                  | 'invalid_trigger_type'
                  | 'missing_trigger_config'
                  | 'unknown_trigger_config'
                  | 'invalid_cron'
                  | 'dangling_entry'
                  | 'duplicate_node_id'
                  | 'invalid_node_type'
                  | 'missing_required_param'
                  | 'unknown_param'
                  | 'invalid_param_type'
                  | 'invalid_enum_value'
                  | 'invalid_output_schema'
                  | 'invalid_edge'
                  | 'dangling_reference'
                  | 'invalid_template'
                  | 'invalid_secret_ref'
                  | 'invalid_usage'
                  | 'invalid_input_schema'
                  | 'workflow_already_exists'
                  | 'workflow_changed'
                  | 'workflow_not_published'
                  | 'idempotency_key_reused'
                  | 'approval_already_decided'
                  | 'run_already_terminal'
                  | 'run_not_finished'
                  | 'bulk_action_active'
                  | 'bulk_count_changed'
                  | 'retention_unavailable'
                  | 'feature_disabled'
                  | 'rate_limited'
                  | 'queue_full'
                  | 'range_too_large'
                  | 'compile_failed'
                  | 'compile_upstream_failed'
                  | 'secrets_unavailable'
                  | 'secret_missing'
                  | 'webhook_signature_missing'
                  | 'webhook_signature_invalid'
                  | 'database_unavailable'
                  | 'database_busy'
                  | 'draining'
                  | 'internal_error';
                details?: {
                  code: string;
                  message: string;
                  path: string;
                }[];
                message: string;
              };
            };
          };
        };
        /** @description Default Response */
        403: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              error: {
                /** @enum {string} */
                code:
                  | 'unauthorized'
                  | 'forbidden'
                  | 'webhook_secret_missing'
                  | 'webhook_secret_invalid'
                  | 'not_found'
                  | 'invalid_request'
                  | 'payload_too_large'
                  | 'unsupported_media_type'
                  | 'invalid_trigger_type'
                  | 'missing_trigger_config'
                  | 'unknown_trigger_config'
                  | 'invalid_cron'
                  | 'dangling_entry'
                  | 'duplicate_node_id'
                  | 'invalid_node_type'
                  | 'missing_required_param'
                  | 'unknown_param'
                  | 'invalid_param_type'
                  | 'invalid_enum_value'
                  | 'invalid_output_schema'
                  | 'invalid_edge'
                  | 'dangling_reference'
                  | 'invalid_template'
                  | 'invalid_secret_ref'
                  | 'invalid_usage'
                  | 'invalid_input_schema'
                  | 'workflow_already_exists'
                  | 'workflow_changed'
                  | 'workflow_not_published'
                  | 'idempotency_key_reused'
                  | 'approval_already_decided'
                  | 'run_already_terminal'
                  | 'run_not_finished'
                  | 'bulk_action_active'
                  | 'bulk_count_changed'
                  | 'retention_unavailable'
                  | 'feature_disabled'
                  | 'rate_limited'
                  | 'queue_full'
                  | 'range_too_large'
                  | 'compile_failed'
                  | 'compile_upstream_failed'
                  | 'secrets_unavailable'
                  | 'secret_missing'
                  | 'webhook_signature_missing'
                  | 'webhook_signature_invalid'
                  | 'database_unavailable'
                  | 'database_busy'
                  | 'draining'
                  | 'internal_error';
                details?: {
                  code: string;
                  message: string;
                  path: string;
                }[];
                message: string;
              };
            };
          };
        };
        /** @description Default Response */
        500: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              error: {
                /** @enum {string} */
                code:
                  | 'unauthorized'
                  | 'forbidden'
                  | 'webhook_secret_missing'
                  | 'webhook_secret_invalid'
                  | 'not_found'
                  | 'invalid_request'
                  | 'payload_too_large'
                  | 'unsupported_media_type'
                  | 'invalid_trigger_type'
                  | 'missing_trigger_config'
                  | 'unknown_trigger_config'
                  | 'invalid_cron'
                  | 'dangling_entry'
                  | 'duplicate_node_id'
                  | 'invalid_node_type'
                  | 'missing_required_param'
                  | 'unknown_param'
                  | 'invalid_param_type'
                  | 'invalid_enum_value'
                  | 'invalid_output_schema'
                  | 'invalid_edge'
                  | 'dangling_reference'
                  | 'invalid_template'
                  | 'invalid_secret_ref'
                  | 'invalid_usage'
                  | 'invalid_input_schema'
                  | 'workflow_already_exists'
                  | 'workflow_changed'
                  | 'workflow_not_published'
                  | 'idempotency_key_reused'
                  | 'approval_already_decided'
                  | 'run_already_terminal'
                  | 'run_not_finished'
                  | 'bulk_action_active'
                  | 'bulk_count_changed'
                  | 'retention_unavailable'
                  | 'feature_disabled'
                  | 'rate_limited'
                  | 'queue_full'
                  | 'range_too_large'
                  | 'compile_failed'
                  | 'compile_upstream_failed'
                  | 'secrets_unavailable'
                  | 'secret_missing'
                  | 'webhook_signature_missing'
                  | 'webhook_signature_invalid'
                  | 'database_unavailable'
                  | 'database_busy'
                  | 'draining'
                  | 'internal_error';
                details?: {
                  code: string;
                  message: string;
                  path: string;
                }[];
                message: string;
              };
            };
          };
        };
        /** @description Default Response */
        503: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              error: {
                /** @enum {string} */
                code:
                  | 'unauthorized'
                  | 'forbidden'
                  | 'webhook_secret_missing'
                  | 'webhook_secret_invalid'
                  | 'not_found'
                  | 'invalid_request'
                  | 'payload_too_large'
                  | 'unsupported_media_type'
                  | 'invalid_trigger_type'
                  | 'missing_trigger_config'
                  | 'unknown_trigger_config'
                  | 'invalid_cron'
                  | 'dangling_entry'
                  | 'duplicate_node_id'
                  | 'invalid_node_type'
                  | 'missing_required_param'
                  | 'unknown_param'
                  | 'invalid_param_type'
                  | 'invalid_enum_value'
                  | 'invalid_output_schema'
                  | 'invalid_edge'
                  | 'dangling_reference'
                  | 'invalid_template'
                  | 'invalid_secret_ref'
                  | 'invalid_usage'
                  | 'invalid_input_schema'
                  | 'workflow_already_exists'
                  | 'workflow_changed'
                  | 'workflow_not_published'
                  | 'idempotency_key_reused'
                  | 'approval_already_decided'
                  | 'run_already_terminal'
                  | 'run_not_finished'
                  | 'bulk_action_active'
                  | 'bulk_count_changed'
                  | 'retention_unavailable'
                  | 'feature_disabled'
                  | 'rate_limited'
                  | 'queue_full'
                  | 'range_too_large'
                  | 'compile_failed'
                  | 'compile_upstream_failed'
                  | 'secrets_unavailable'
                  | 'secret_missing'
                  | 'webhook_signature_missing'
                  | 'webhook_signature_invalid'
                  | 'database_unavailable'
                  | 'database_busy'
                  | 'draining'
                  | 'internal_error';
                details?: {
                  code: string;
                  message: string;
                  path: string;
                }[];
                message: string;
              };
            };
          };
        };
      };
    };
    put?: never;
    post?: never;
    delete?: never;
    options?: never;
    head?: never;
    patch?: never;
    trace?: never;
  };
  '/audit-events/export': {
    parameters: {
      query?: never;
      header?: never;
      path?: never;
      cookie?: never;
    };
    /** @description The filtered events as JSON Lines or CSV, as a file. The export is itself audited. */
    get: {
      parameters: {
        query?: {
          /** @description Only events with this action, for example published */
          action?: string;
          /** @description Only events by this user or API key id */
          actorId?: string;
          /** @description Only events by this kind of actor */
          actorType?: 'user' | 'api_key' | 'demo_token' | 'system';
          /** @description Only events in this area */
          area?:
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
          /** @description Only events through this channel */
          channel?: 'console' | 'api' | 'cli' | 'scheduler' | 'system';
          /** @description jsonl (one event per line) or csv; default jsonl */
          format?: 'jsonl' | 'csv';
          /** @description Only events at or after this time */
          from?: string & (unknown & unknown);
          /** @description Only events with this outcome */
          outcome?: 'success' | 'failure' | 'denied';
          /** @description Only events on this target id */
          targetId?: string;
          /** @description Only events on this kind of target */
          targetType?: string;
          /** @description Only events before this time */
          to?: string & (unknown & unknown);
        };
        header?: never;
        path?: never;
        cookie?: never;
      };
      requestBody?: never;
      responses: {
        /** @description JSON Lines (application/x-ndjson) or CSV (text/csv) */
        200: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/x-ndjson': string;
            'text/csv': string;
          };
        };
        /** @description Default Response */
        400: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              error: {
                /** @enum {string} */
                code:
                  | 'unauthorized'
                  | 'forbidden'
                  | 'webhook_secret_missing'
                  | 'webhook_secret_invalid'
                  | 'not_found'
                  | 'invalid_request'
                  | 'payload_too_large'
                  | 'unsupported_media_type'
                  | 'invalid_trigger_type'
                  | 'missing_trigger_config'
                  | 'unknown_trigger_config'
                  | 'invalid_cron'
                  | 'dangling_entry'
                  | 'duplicate_node_id'
                  | 'invalid_node_type'
                  | 'missing_required_param'
                  | 'unknown_param'
                  | 'invalid_param_type'
                  | 'invalid_enum_value'
                  | 'invalid_output_schema'
                  | 'invalid_edge'
                  | 'dangling_reference'
                  | 'invalid_template'
                  | 'invalid_secret_ref'
                  | 'invalid_usage'
                  | 'invalid_input_schema'
                  | 'workflow_already_exists'
                  | 'workflow_changed'
                  | 'workflow_not_published'
                  | 'idempotency_key_reused'
                  | 'approval_already_decided'
                  | 'run_already_terminal'
                  | 'run_not_finished'
                  | 'bulk_action_active'
                  | 'bulk_count_changed'
                  | 'retention_unavailable'
                  | 'feature_disabled'
                  | 'rate_limited'
                  | 'queue_full'
                  | 'range_too_large'
                  | 'compile_failed'
                  | 'compile_upstream_failed'
                  | 'secrets_unavailable'
                  | 'secret_missing'
                  | 'webhook_signature_missing'
                  | 'webhook_signature_invalid'
                  | 'database_unavailable'
                  | 'database_busy'
                  | 'draining'
                  | 'internal_error';
                details?: {
                  code: string;
                  message: string;
                  path: string;
                }[];
                message: string;
              };
            };
          };
        };
        /** @description Default Response */
        401: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              error: {
                /** @enum {string} */
                code:
                  | 'unauthorized'
                  | 'forbidden'
                  | 'webhook_secret_missing'
                  | 'webhook_secret_invalid'
                  | 'not_found'
                  | 'invalid_request'
                  | 'payload_too_large'
                  | 'unsupported_media_type'
                  | 'invalid_trigger_type'
                  | 'missing_trigger_config'
                  | 'unknown_trigger_config'
                  | 'invalid_cron'
                  | 'dangling_entry'
                  | 'duplicate_node_id'
                  | 'invalid_node_type'
                  | 'missing_required_param'
                  | 'unknown_param'
                  | 'invalid_param_type'
                  | 'invalid_enum_value'
                  | 'invalid_output_schema'
                  | 'invalid_edge'
                  | 'dangling_reference'
                  | 'invalid_template'
                  | 'invalid_secret_ref'
                  | 'invalid_usage'
                  | 'invalid_input_schema'
                  | 'workflow_already_exists'
                  | 'workflow_changed'
                  | 'workflow_not_published'
                  | 'idempotency_key_reused'
                  | 'approval_already_decided'
                  | 'run_already_terminal'
                  | 'run_not_finished'
                  | 'bulk_action_active'
                  | 'bulk_count_changed'
                  | 'retention_unavailable'
                  | 'feature_disabled'
                  | 'rate_limited'
                  | 'queue_full'
                  | 'range_too_large'
                  | 'compile_failed'
                  | 'compile_upstream_failed'
                  | 'secrets_unavailable'
                  | 'secret_missing'
                  | 'webhook_signature_missing'
                  | 'webhook_signature_invalid'
                  | 'database_unavailable'
                  | 'database_busy'
                  | 'draining'
                  | 'internal_error';
                details?: {
                  code: string;
                  message: string;
                  path: string;
                }[];
                message: string;
              };
            };
          };
        };
        /** @description Default Response */
        403: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              error: {
                /** @enum {string} */
                code:
                  | 'unauthorized'
                  | 'forbidden'
                  | 'webhook_secret_missing'
                  | 'webhook_secret_invalid'
                  | 'not_found'
                  | 'invalid_request'
                  | 'payload_too_large'
                  | 'unsupported_media_type'
                  | 'invalid_trigger_type'
                  | 'missing_trigger_config'
                  | 'unknown_trigger_config'
                  | 'invalid_cron'
                  | 'dangling_entry'
                  | 'duplicate_node_id'
                  | 'invalid_node_type'
                  | 'missing_required_param'
                  | 'unknown_param'
                  | 'invalid_param_type'
                  | 'invalid_enum_value'
                  | 'invalid_output_schema'
                  | 'invalid_edge'
                  | 'dangling_reference'
                  | 'invalid_template'
                  | 'invalid_secret_ref'
                  | 'invalid_usage'
                  | 'invalid_input_schema'
                  | 'workflow_already_exists'
                  | 'workflow_changed'
                  | 'workflow_not_published'
                  | 'idempotency_key_reused'
                  | 'approval_already_decided'
                  | 'run_already_terminal'
                  | 'run_not_finished'
                  | 'bulk_action_active'
                  | 'bulk_count_changed'
                  | 'retention_unavailable'
                  | 'feature_disabled'
                  | 'rate_limited'
                  | 'queue_full'
                  | 'range_too_large'
                  | 'compile_failed'
                  | 'compile_upstream_failed'
                  | 'secrets_unavailable'
                  | 'secret_missing'
                  | 'webhook_signature_missing'
                  | 'webhook_signature_invalid'
                  | 'database_unavailable'
                  | 'database_busy'
                  | 'draining'
                  | 'internal_error';
                details?: {
                  code: string;
                  message: string;
                  path: string;
                }[];
                message: string;
              };
            };
          };
        };
        /** @description Default Response */
        422: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              error: {
                /** @enum {string} */
                code:
                  | 'unauthorized'
                  | 'forbidden'
                  | 'webhook_secret_missing'
                  | 'webhook_secret_invalid'
                  | 'not_found'
                  | 'invalid_request'
                  | 'payload_too_large'
                  | 'unsupported_media_type'
                  | 'invalid_trigger_type'
                  | 'missing_trigger_config'
                  | 'unknown_trigger_config'
                  | 'invalid_cron'
                  | 'dangling_entry'
                  | 'duplicate_node_id'
                  | 'invalid_node_type'
                  | 'missing_required_param'
                  | 'unknown_param'
                  | 'invalid_param_type'
                  | 'invalid_enum_value'
                  | 'invalid_output_schema'
                  | 'invalid_edge'
                  | 'dangling_reference'
                  | 'invalid_template'
                  | 'invalid_secret_ref'
                  | 'invalid_usage'
                  | 'invalid_input_schema'
                  | 'workflow_already_exists'
                  | 'workflow_changed'
                  | 'workflow_not_published'
                  | 'idempotency_key_reused'
                  | 'approval_already_decided'
                  | 'run_already_terminal'
                  | 'run_not_finished'
                  | 'bulk_action_active'
                  | 'bulk_count_changed'
                  | 'retention_unavailable'
                  | 'feature_disabled'
                  | 'rate_limited'
                  | 'queue_full'
                  | 'range_too_large'
                  | 'compile_failed'
                  | 'compile_upstream_failed'
                  | 'secrets_unavailable'
                  | 'secret_missing'
                  | 'webhook_signature_missing'
                  | 'webhook_signature_invalid'
                  | 'database_unavailable'
                  | 'database_busy'
                  | 'draining'
                  | 'internal_error';
                details?: {
                  code: string;
                  message: string;
                  path: string;
                }[];
                message: string;
              };
            };
          };
        };
        /** @description Default Response */
        500: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              error: {
                /** @enum {string} */
                code:
                  | 'unauthorized'
                  | 'forbidden'
                  | 'webhook_secret_missing'
                  | 'webhook_secret_invalid'
                  | 'not_found'
                  | 'invalid_request'
                  | 'payload_too_large'
                  | 'unsupported_media_type'
                  | 'invalid_trigger_type'
                  | 'missing_trigger_config'
                  | 'unknown_trigger_config'
                  | 'invalid_cron'
                  | 'dangling_entry'
                  | 'duplicate_node_id'
                  | 'invalid_node_type'
                  | 'missing_required_param'
                  | 'unknown_param'
                  | 'invalid_param_type'
                  | 'invalid_enum_value'
                  | 'invalid_output_schema'
                  | 'invalid_edge'
                  | 'dangling_reference'
                  | 'invalid_template'
                  | 'invalid_secret_ref'
                  | 'invalid_usage'
                  | 'invalid_input_schema'
                  | 'workflow_already_exists'
                  | 'workflow_changed'
                  | 'workflow_not_published'
                  | 'idempotency_key_reused'
                  | 'approval_already_decided'
                  | 'run_already_terminal'
                  | 'run_not_finished'
                  | 'bulk_action_active'
                  | 'bulk_count_changed'
                  | 'retention_unavailable'
                  | 'feature_disabled'
                  | 'rate_limited'
                  | 'queue_full'
                  | 'range_too_large'
                  | 'compile_failed'
                  | 'compile_upstream_failed'
                  | 'secrets_unavailable'
                  | 'secret_missing'
                  | 'webhook_signature_missing'
                  | 'webhook_signature_invalid'
                  | 'database_unavailable'
                  | 'database_busy'
                  | 'draining'
                  | 'internal_error';
                details?: {
                  code: string;
                  message: string;
                  path: string;
                }[];
                message: string;
              };
            };
          };
        };
        /** @description Default Response */
        503: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              error: {
                /** @enum {string} */
                code:
                  | 'unauthorized'
                  | 'forbidden'
                  | 'webhook_secret_missing'
                  | 'webhook_secret_invalid'
                  | 'not_found'
                  | 'invalid_request'
                  | 'payload_too_large'
                  | 'unsupported_media_type'
                  | 'invalid_trigger_type'
                  | 'missing_trigger_config'
                  | 'unknown_trigger_config'
                  | 'invalid_cron'
                  | 'dangling_entry'
                  | 'duplicate_node_id'
                  | 'invalid_node_type'
                  | 'missing_required_param'
                  | 'unknown_param'
                  | 'invalid_param_type'
                  | 'invalid_enum_value'
                  | 'invalid_output_schema'
                  | 'invalid_edge'
                  | 'dangling_reference'
                  | 'invalid_template'
                  | 'invalid_secret_ref'
                  | 'invalid_usage'
                  | 'invalid_input_schema'
                  | 'workflow_already_exists'
                  | 'workflow_changed'
                  | 'workflow_not_published'
                  | 'idempotency_key_reused'
                  | 'approval_already_decided'
                  | 'run_already_terminal'
                  | 'run_not_finished'
                  | 'bulk_action_active'
                  | 'bulk_count_changed'
                  | 'retention_unavailable'
                  | 'feature_disabled'
                  | 'rate_limited'
                  | 'queue_full'
                  | 'range_too_large'
                  | 'compile_failed'
                  | 'compile_upstream_failed'
                  | 'secrets_unavailable'
                  | 'secret_missing'
                  | 'webhook_signature_missing'
                  | 'webhook_signature_invalid'
                  | 'database_unavailable'
                  | 'database_busy'
                  | 'draining'
                  | 'internal_error';
                details?: {
                  code: string;
                  message: string;
                  path: string;
                }[];
                message: string;
              };
            };
          };
        };
      };
    };
    put?: never;
    post?: never;
    delete?: never;
    options?: never;
    head?: never;
    patch?: never;
    trace?: never;
  };
  '/audit-events/verify': {
    parameters: {
      query?: never;
      header?: never;
      path?: never;
      cookie?: never;
    };
    /** @description Rehashes the sealed chain over a time range's events and names the first seal that fails. */
    get: {
      parameters: {
        query?: {
          /** @description Check events at or after this time */
          from?: string & (unknown & unknown);
          /** @description Check events before this time */
          to?: string & (unknown & unknown);
        };
        header?: never;
        path?: never;
        cookie?: never;
      };
      requestBody?: never;
      responses: {
        /** @description Default Response */
        200: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              /** @description The first seal that failed, and why; null unless broken */
              broken: {
                /** @enum {string} */
                reason:
                  | 'hash_mismatch'
                  | 'count_mismatch'
                  | 'rows_missing'
                  | 'chain_gap'
                  | 'unsealed_gap';
                seq: number;
              } | null;
              /** @description Sealed events rehashed, the range's and their seals' */
              events_checked: number;
              /** @description The range's events not sealed yet */
              events_unsealed: number;
              first_seq: number | null;
              from: string | null;
              last_seq: number | null;
              seals_checked: number;
              /** @description Leading seals whose rows retention dropped: linked, not rehashed */
              seals_retired: number;
              /** @enum {string} */
              status: 'verified' | 'broken' | 'pending' | 'empty';
              to: string | null;
            };
          };
        };
        /** @description Default Response */
        400: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              error: {
                /** @enum {string} */
                code:
                  | 'unauthorized'
                  | 'forbidden'
                  | 'webhook_secret_missing'
                  | 'webhook_secret_invalid'
                  | 'not_found'
                  | 'invalid_request'
                  | 'payload_too_large'
                  | 'unsupported_media_type'
                  | 'invalid_trigger_type'
                  | 'missing_trigger_config'
                  | 'unknown_trigger_config'
                  | 'invalid_cron'
                  | 'dangling_entry'
                  | 'duplicate_node_id'
                  | 'invalid_node_type'
                  | 'missing_required_param'
                  | 'unknown_param'
                  | 'invalid_param_type'
                  | 'invalid_enum_value'
                  | 'invalid_output_schema'
                  | 'invalid_edge'
                  | 'dangling_reference'
                  | 'invalid_template'
                  | 'invalid_secret_ref'
                  | 'invalid_usage'
                  | 'invalid_input_schema'
                  | 'workflow_already_exists'
                  | 'workflow_changed'
                  | 'workflow_not_published'
                  | 'idempotency_key_reused'
                  | 'approval_already_decided'
                  | 'run_already_terminal'
                  | 'run_not_finished'
                  | 'bulk_action_active'
                  | 'bulk_count_changed'
                  | 'retention_unavailable'
                  | 'feature_disabled'
                  | 'rate_limited'
                  | 'queue_full'
                  | 'range_too_large'
                  | 'compile_failed'
                  | 'compile_upstream_failed'
                  | 'secrets_unavailable'
                  | 'secret_missing'
                  | 'webhook_signature_missing'
                  | 'webhook_signature_invalid'
                  | 'database_unavailable'
                  | 'database_busy'
                  | 'draining'
                  | 'internal_error';
                details?: {
                  code: string;
                  message: string;
                  path: string;
                }[];
                message: string;
              };
            };
          };
        };
        /** @description Default Response */
        401: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              error: {
                /** @enum {string} */
                code:
                  | 'unauthorized'
                  | 'forbidden'
                  | 'webhook_secret_missing'
                  | 'webhook_secret_invalid'
                  | 'not_found'
                  | 'invalid_request'
                  | 'payload_too_large'
                  | 'unsupported_media_type'
                  | 'invalid_trigger_type'
                  | 'missing_trigger_config'
                  | 'unknown_trigger_config'
                  | 'invalid_cron'
                  | 'dangling_entry'
                  | 'duplicate_node_id'
                  | 'invalid_node_type'
                  | 'missing_required_param'
                  | 'unknown_param'
                  | 'invalid_param_type'
                  | 'invalid_enum_value'
                  | 'invalid_output_schema'
                  | 'invalid_edge'
                  | 'dangling_reference'
                  | 'invalid_template'
                  | 'invalid_secret_ref'
                  | 'invalid_usage'
                  | 'invalid_input_schema'
                  | 'workflow_already_exists'
                  | 'workflow_changed'
                  | 'workflow_not_published'
                  | 'idempotency_key_reused'
                  | 'approval_already_decided'
                  | 'run_already_terminal'
                  | 'run_not_finished'
                  | 'bulk_action_active'
                  | 'bulk_count_changed'
                  | 'retention_unavailable'
                  | 'feature_disabled'
                  | 'rate_limited'
                  | 'queue_full'
                  | 'range_too_large'
                  | 'compile_failed'
                  | 'compile_upstream_failed'
                  | 'secrets_unavailable'
                  | 'secret_missing'
                  | 'webhook_signature_missing'
                  | 'webhook_signature_invalid'
                  | 'database_unavailable'
                  | 'database_busy'
                  | 'draining'
                  | 'internal_error';
                details?: {
                  code: string;
                  message: string;
                  path: string;
                }[];
                message: string;
              };
            };
          };
        };
        /** @description Default Response */
        403: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              error: {
                /** @enum {string} */
                code:
                  | 'unauthorized'
                  | 'forbidden'
                  | 'webhook_secret_missing'
                  | 'webhook_secret_invalid'
                  | 'not_found'
                  | 'invalid_request'
                  | 'payload_too_large'
                  | 'unsupported_media_type'
                  | 'invalid_trigger_type'
                  | 'missing_trigger_config'
                  | 'unknown_trigger_config'
                  | 'invalid_cron'
                  | 'dangling_entry'
                  | 'duplicate_node_id'
                  | 'invalid_node_type'
                  | 'missing_required_param'
                  | 'unknown_param'
                  | 'invalid_param_type'
                  | 'invalid_enum_value'
                  | 'invalid_output_schema'
                  | 'invalid_edge'
                  | 'dangling_reference'
                  | 'invalid_template'
                  | 'invalid_secret_ref'
                  | 'invalid_usage'
                  | 'invalid_input_schema'
                  | 'workflow_already_exists'
                  | 'workflow_changed'
                  | 'workflow_not_published'
                  | 'idempotency_key_reused'
                  | 'approval_already_decided'
                  | 'run_already_terminal'
                  | 'run_not_finished'
                  | 'bulk_action_active'
                  | 'bulk_count_changed'
                  | 'retention_unavailable'
                  | 'feature_disabled'
                  | 'rate_limited'
                  | 'queue_full'
                  | 'range_too_large'
                  | 'compile_failed'
                  | 'compile_upstream_failed'
                  | 'secrets_unavailable'
                  | 'secret_missing'
                  | 'webhook_signature_missing'
                  | 'webhook_signature_invalid'
                  | 'database_unavailable'
                  | 'database_busy'
                  | 'draining'
                  | 'internal_error';
                details?: {
                  code: string;
                  message: string;
                  path: string;
                }[];
                message: string;
              };
            };
          };
        };
        /** @description Default Response */
        422: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              error: {
                /** @enum {string} */
                code:
                  | 'unauthorized'
                  | 'forbidden'
                  | 'webhook_secret_missing'
                  | 'webhook_secret_invalid'
                  | 'not_found'
                  | 'invalid_request'
                  | 'payload_too_large'
                  | 'unsupported_media_type'
                  | 'invalid_trigger_type'
                  | 'missing_trigger_config'
                  | 'unknown_trigger_config'
                  | 'invalid_cron'
                  | 'dangling_entry'
                  | 'duplicate_node_id'
                  | 'invalid_node_type'
                  | 'missing_required_param'
                  | 'unknown_param'
                  | 'invalid_param_type'
                  | 'invalid_enum_value'
                  | 'invalid_output_schema'
                  | 'invalid_edge'
                  | 'dangling_reference'
                  | 'invalid_template'
                  | 'invalid_secret_ref'
                  | 'invalid_usage'
                  | 'invalid_input_schema'
                  | 'workflow_already_exists'
                  | 'workflow_changed'
                  | 'workflow_not_published'
                  | 'idempotency_key_reused'
                  | 'approval_already_decided'
                  | 'run_already_terminal'
                  | 'run_not_finished'
                  | 'bulk_action_active'
                  | 'bulk_count_changed'
                  | 'retention_unavailable'
                  | 'feature_disabled'
                  | 'rate_limited'
                  | 'queue_full'
                  | 'range_too_large'
                  | 'compile_failed'
                  | 'compile_upstream_failed'
                  | 'secrets_unavailable'
                  | 'secret_missing'
                  | 'webhook_signature_missing'
                  | 'webhook_signature_invalid'
                  | 'database_unavailable'
                  | 'database_busy'
                  | 'draining'
                  | 'internal_error';
                details?: {
                  code: string;
                  message: string;
                  path: string;
                }[];
                message: string;
              };
            };
          };
        };
        /** @description Default Response */
        500: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              error: {
                /** @enum {string} */
                code:
                  | 'unauthorized'
                  | 'forbidden'
                  | 'webhook_secret_missing'
                  | 'webhook_secret_invalid'
                  | 'not_found'
                  | 'invalid_request'
                  | 'payload_too_large'
                  | 'unsupported_media_type'
                  | 'invalid_trigger_type'
                  | 'missing_trigger_config'
                  | 'unknown_trigger_config'
                  | 'invalid_cron'
                  | 'dangling_entry'
                  | 'duplicate_node_id'
                  | 'invalid_node_type'
                  | 'missing_required_param'
                  | 'unknown_param'
                  | 'invalid_param_type'
                  | 'invalid_enum_value'
                  | 'invalid_output_schema'
                  | 'invalid_edge'
                  | 'dangling_reference'
                  | 'invalid_template'
                  | 'invalid_secret_ref'
                  | 'invalid_usage'
                  | 'invalid_input_schema'
                  | 'workflow_already_exists'
                  | 'workflow_changed'
                  | 'workflow_not_published'
                  | 'idempotency_key_reused'
                  | 'approval_already_decided'
                  | 'run_already_terminal'
                  | 'run_not_finished'
                  | 'bulk_action_active'
                  | 'bulk_count_changed'
                  | 'retention_unavailable'
                  | 'feature_disabled'
                  | 'rate_limited'
                  | 'queue_full'
                  | 'range_too_large'
                  | 'compile_failed'
                  | 'compile_upstream_failed'
                  | 'secrets_unavailable'
                  | 'secret_missing'
                  | 'webhook_signature_missing'
                  | 'webhook_signature_invalid'
                  | 'database_unavailable'
                  | 'database_busy'
                  | 'draining'
                  | 'internal_error';
                details?: {
                  code: string;
                  message: string;
                  path: string;
                }[];
                message: string;
              };
            };
          };
        };
        /** @description Default Response */
        503: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              error: {
                /** @enum {string} */
                code:
                  | 'unauthorized'
                  | 'forbidden'
                  | 'webhook_secret_missing'
                  | 'webhook_secret_invalid'
                  | 'not_found'
                  | 'invalid_request'
                  | 'payload_too_large'
                  | 'unsupported_media_type'
                  | 'invalid_trigger_type'
                  | 'missing_trigger_config'
                  | 'unknown_trigger_config'
                  | 'invalid_cron'
                  | 'dangling_entry'
                  | 'duplicate_node_id'
                  | 'invalid_node_type'
                  | 'missing_required_param'
                  | 'unknown_param'
                  | 'invalid_param_type'
                  | 'invalid_enum_value'
                  | 'invalid_output_schema'
                  | 'invalid_edge'
                  | 'dangling_reference'
                  | 'invalid_template'
                  | 'invalid_secret_ref'
                  | 'invalid_usage'
                  | 'invalid_input_schema'
                  | 'workflow_already_exists'
                  | 'workflow_changed'
                  | 'workflow_not_published'
                  | 'idempotency_key_reused'
                  | 'approval_already_decided'
                  | 'run_already_terminal'
                  | 'run_not_finished'
                  | 'bulk_action_active'
                  | 'bulk_count_changed'
                  | 'retention_unavailable'
                  | 'feature_disabled'
                  | 'rate_limited'
                  | 'queue_full'
                  | 'range_too_large'
                  | 'compile_failed'
                  | 'compile_upstream_failed'
                  | 'secrets_unavailable'
                  | 'secret_missing'
                  | 'webhook_signature_missing'
                  | 'webhook_signature_invalid'
                  | 'database_unavailable'
                  | 'database_busy'
                  | 'draining'
                  | 'internal_error';
                details?: {
                  code: string;
                  message: string;
                  path: string;
                }[];
                message: string;
              };
            };
          };
        };
      };
    };
    put?: never;
    post?: never;
    delete?: never;
    options?: never;
    head?: never;
    patch?: never;
    trace?: never;
  };
  '/bulk-actions/{bulkActionId}': {
    parameters: {
      query?: never;
      header?: never;
      path?: never;
      cookie?: never;
    };
    /** @description A bulk action and how far it has got. */
    get: {
      parameters: {
        query?: never;
        header?: never;
        path: {
          bulkActionId: string;
        };
        cookie?: never;
      };
      requestBody?: never;
      responses: {
        /** @description Default Response */
        200: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              /** @enum {string} */
              action: 'cancel' | 'rerun';
              bulk_action_id: string;
              counts: {
                done: number;
                failed: number;
                pending: number;
                skipped: number;
              };
              /** Format: date-time */
              created_at: string;
              filter: {
                /** @description Only runs created at or after this time */
                createdFrom?: string & (unknown & unknown);
                /** @description Only runs created before this time */
                createdTo?: string & (unknown & unknown);
                /** @description Only runs that ended with this error.code */
                errorCode?: string;
                /** @description Only runs whose run_id starts with this */
                idPrefix?: string;
                /** @description Only runs in one of these statuses */
                status?: (
                  'queued' | 'running' | 'waiting_approval' | 'succeeded' | 'failed' | 'cancelled'
                )[];
                /**
                 * @description Only runs started this way
                 * @enum {string}
                 */
                trigger?: 'manual' | 'webhook' | 'schedule';
                /** @description Only runs of this workflow */
                workflowId?: string;
              };
              finished_at: string | null;
              /** @enum {string} */
              status: 'queued' | 'running' | 'done' | 'stopped';
              total: number;
              version: ('original' | 'current') | null;
            };
          };
        };
        /** @description Default Response */
        400: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              error: {
                /** @enum {string} */
                code:
                  | 'unauthorized'
                  | 'forbidden'
                  | 'webhook_secret_missing'
                  | 'webhook_secret_invalid'
                  | 'not_found'
                  | 'invalid_request'
                  | 'payload_too_large'
                  | 'unsupported_media_type'
                  | 'invalid_trigger_type'
                  | 'missing_trigger_config'
                  | 'unknown_trigger_config'
                  | 'invalid_cron'
                  | 'dangling_entry'
                  | 'duplicate_node_id'
                  | 'invalid_node_type'
                  | 'missing_required_param'
                  | 'unknown_param'
                  | 'invalid_param_type'
                  | 'invalid_enum_value'
                  | 'invalid_output_schema'
                  | 'invalid_edge'
                  | 'dangling_reference'
                  | 'invalid_template'
                  | 'invalid_secret_ref'
                  | 'invalid_usage'
                  | 'invalid_input_schema'
                  | 'workflow_already_exists'
                  | 'workflow_changed'
                  | 'workflow_not_published'
                  | 'idempotency_key_reused'
                  | 'approval_already_decided'
                  | 'run_already_terminal'
                  | 'run_not_finished'
                  | 'bulk_action_active'
                  | 'bulk_count_changed'
                  | 'retention_unavailable'
                  | 'feature_disabled'
                  | 'rate_limited'
                  | 'queue_full'
                  | 'range_too_large'
                  | 'compile_failed'
                  | 'compile_upstream_failed'
                  | 'secrets_unavailable'
                  | 'secret_missing'
                  | 'webhook_signature_missing'
                  | 'webhook_signature_invalid'
                  | 'database_unavailable'
                  | 'database_busy'
                  | 'draining'
                  | 'internal_error';
                details?: {
                  code: string;
                  message: string;
                  path: string;
                }[];
                message: string;
              };
            };
          };
        };
        /** @description Default Response */
        401: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              error: {
                /** @enum {string} */
                code:
                  | 'unauthorized'
                  | 'forbidden'
                  | 'webhook_secret_missing'
                  | 'webhook_secret_invalid'
                  | 'not_found'
                  | 'invalid_request'
                  | 'payload_too_large'
                  | 'unsupported_media_type'
                  | 'invalid_trigger_type'
                  | 'missing_trigger_config'
                  | 'unknown_trigger_config'
                  | 'invalid_cron'
                  | 'dangling_entry'
                  | 'duplicate_node_id'
                  | 'invalid_node_type'
                  | 'missing_required_param'
                  | 'unknown_param'
                  | 'invalid_param_type'
                  | 'invalid_enum_value'
                  | 'invalid_output_schema'
                  | 'invalid_edge'
                  | 'dangling_reference'
                  | 'invalid_template'
                  | 'invalid_secret_ref'
                  | 'invalid_usage'
                  | 'invalid_input_schema'
                  | 'workflow_already_exists'
                  | 'workflow_changed'
                  | 'workflow_not_published'
                  | 'idempotency_key_reused'
                  | 'approval_already_decided'
                  | 'run_already_terminal'
                  | 'run_not_finished'
                  | 'bulk_action_active'
                  | 'bulk_count_changed'
                  | 'retention_unavailable'
                  | 'feature_disabled'
                  | 'rate_limited'
                  | 'queue_full'
                  | 'range_too_large'
                  | 'compile_failed'
                  | 'compile_upstream_failed'
                  | 'secrets_unavailable'
                  | 'secret_missing'
                  | 'webhook_signature_missing'
                  | 'webhook_signature_invalid'
                  | 'database_unavailable'
                  | 'database_busy'
                  | 'draining'
                  | 'internal_error';
                details?: {
                  code: string;
                  message: string;
                  path: string;
                }[];
                message: string;
              };
            };
          };
        };
        /** @description Default Response */
        403: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              error: {
                /** @enum {string} */
                code:
                  | 'unauthorized'
                  | 'forbidden'
                  | 'webhook_secret_missing'
                  | 'webhook_secret_invalid'
                  | 'not_found'
                  | 'invalid_request'
                  | 'payload_too_large'
                  | 'unsupported_media_type'
                  | 'invalid_trigger_type'
                  | 'missing_trigger_config'
                  | 'unknown_trigger_config'
                  | 'invalid_cron'
                  | 'dangling_entry'
                  | 'duplicate_node_id'
                  | 'invalid_node_type'
                  | 'missing_required_param'
                  | 'unknown_param'
                  | 'invalid_param_type'
                  | 'invalid_enum_value'
                  | 'invalid_output_schema'
                  | 'invalid_edge'
                  | 'dangling_reference'
                  | 'invalid_template'
                  | 'invalid_secret_ref'
                  | 'invalid_usage'
                  | 'invalid_input_schema'
                  | 'workflow_already_exists'
                  | 'workflow_changed'
                  | 'workflow_not_published'
                  | 'idempotency_key_reused'
                  | 'approval_already_decided'
                  | 'run_already_terminal'
                  | 'run_not_finished'
                  | 'bulk_action_active'
                  | 'bulk_count_changed'
                  | 'retention_unavailable'
                  | 'feature_disabled'
                  | 'rate_limited'
                  | 'queue_full'
                  | 'range_too_large'
                  | 'compile_failed'
                  | 'compile_upstream_failed'
                  | 'secrets_unavailable'
                  | 'secret_missing'
                  | 'webhook_signature_missing'
                  | 'webhook_signature_invalid'
                  | 'database_unavailable'
                  | 'database_busy'
                  | 'draining'
                  | 'internal_error';
                details?: {
                  code: string;
                  message: string;
                  path: string;
                }[];
                message: string;
              };
            };
          };
        };
        /** @description Default Response */
        404: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              error: {
                /** @enum {string} */
                code:
                  | 'unauthorized'
                  | 'forbidden'
                  | 'webhook_secret_missing'
                  | 'webhook_secret_invalid'
                  | 'not_found'
                  | 'invalid_request'
                  | 'payload_too_large'
                  | 'unsupported_media_type'
                  | 'invalid_trigger_type'
                  | 'missing_trigger_config'
                  | 'unknown_trigger_config'
                  | 'invalid_cron'
                  | 'dangling_entry'
                  | 'duplicate_node_id'
                  | 'invalid_node_type'
                  | 'missing_required_param'
                  | 'unknown_param'
                  | 'invalid_param_type'
                  | 'invalid_enum_value'
                  | 'invalid_output_schema'
                  | 'invalid_edge'
                  | 'dangling_reference'
                  | 'invalid_template'
                  | 'invalid_secret_ref'
                  | 'invalid_usage'
                  | 'invalid_input_schema'
                  | 'workflow_already_exists'
                  | 'workflow_changed'
                  | 'workflow_not_published'
                  | 'idempotency_key_reused'
                  | 'approval_already_decided'
                  | 'run_already_terminal'
                  | 'run_not_finished'
                  | 'bulk_action_active'
                  | 'bulk_count_changed'
                  | 'retention_unavailable'
                  | 'feature_disabled'
                  | 'rate_limited'
                  | 'queue_full'
                  | 'range_too_large'
                  | 'compile_failed'
                  | 'compile_upstream_failed'
                  | 'secrets_unavailable'
                  | 'secret_missing'
                  | 'webhook_signature_missing'
                  | 'webhook_signature_invalid'
                  | 'database_unavailable'
                  | 'database_busy'
                  | 'draining'
                  | 'internal_error';
                details?: {
                  code: string;
                  message: string;
                  path: string;
                }[];
                message: string;
              };
            };
          };
        };
        /** @description Default Response */
        409: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              error: {
                /** @enum {string} */
                code:
                  | 'unauthorized'
                  | 'forbidden'
                  | 'webhook_secret_missing'
                  | 'webhook_secret_invalid'
                  | 'not_found'
                  | 'invalid_request'
                  | 'payload_too_large'
                  | 'unsupported_media_type'
                  | 'invalid_trigger_type'
                  | 'missing_trigger_config'
                  | 'unknown_trigger_config'
                  | 'invalid_cron'
                  | 'dangling_entry'
                  | 'duplicate_node_id'
                  | 'invalid_node_type'
                  | 'missing_required_param'
                  | 'unknown_param'
                  | 'invalid_param_type'
                  | 'invalid_enum_value'
                  | 'invalid_output_schema'
                  | 'invalid_edge'
                  | 'dangling_reference'
                  | 'invalid_template'
                  | 'invalid_secret_ref'
                  | 'invalid_usage'
                  | 'invalid_input_schema'
                  | 'workflow_already_exists'
                  | 'workflow_changed'
                  | 'workflow_not_published'
                  | 'idempotency_key_reused'
                  | 'approval_already_decided'
                  | 'run_already_terminal'
                  | 'run_not_finished'
                  | 'bulk_action_active'
                  | 'bulk_count_changed'
                  | 'retention_unavailable'
                  | 'feature_disabled'
                  | 'rate_limited'
                  | 'queue_full'
                  | 'range_too_large'
                  | 'compile_failed'
                  | 'compile_upstream_failed'
                  | 'secrets_unavailable'
                  | 'secret_missing'
                  | 'webhook_signature_missing'
                  | 'webhook_signature_invalid'
                  | 'database_unavailable'
                  | 'database_busy'
                  | 'draining'
                  | 'internal_error';
                details?: {
                  code: string;
                  message: string;
                  path: string;
                }[];
                message: string;
              };
            };
          };
        };
        /** @description Default Response */
        413: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              error: {
                /** @enum {string} */
                code:
                  | 'unauthorized'
                  | 'forbidden'
                  | 'webhook_secret_missing'
                  | 'webhook_secret_invalid'
                  | 'not_found'
                  | 'invalid_request'
                  | 'payload_too_large'
                  | 'unsupported_media_type'
                  | 'invalid_trigger_type'
                  | 'missing_trigger_config'
                  | 'unknown_trigger_config'
                  | 'invalid_cron'
                  | 'dangling_entry'
                  | 'duplicate_node_id'
                  | 'invalid_node_type'
                  | 'missing_required_param'
                  | 'unknown_param'
                  | 'invalid_param_type'
                  | 'invalid_enum_value'
                  | 'invalid_output_schema'
                  | 'invalid_edge'
                  | 'dangling_reference'
                  | 'invalid_template'
                  | 'invalid_secret_ref'
                  | 'invalid_usage'
                  | 'invalid_input_schema'
                  | 'workflow_already_exists'
                  | 'workflow_changed'
                  | 'workflow_not_published'
                  | 'idempotency_key_reused'
                  | 'approval_already_decided'
                  | 'run_already_terminal'
                  | 'run_not_finished'
                  | 'bulk_action_active'
                  | 'bulk_count_changed'
                  | 'retention_unavailable'
                  | 'feature_disabled'
                  | 'rate_limited'
                  | 'queue_full'
                  | 'range_too_large'
                  | 'compile_failed'
                  | 'compile_upstream_failed'
                  | 'secrets_unavailable'
                  | 'secret_missing'
                  | 'webhook_signature_missing'
                  | 'webhook_signature_invalid'
                  | 'database_unavailable'
                  | 'database_busy'
                  | 'draining'
                  | 'internal_error';
                details?: {
                  code: string;
                  message: string;
                  path: string;
                }[];
                message: string;
              };
            };
          };
        };
        /** @description Default Response */
        415: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              error: {
                /** @enum {string} */
                code:
                  | 'unauthorized'
                  | 'forbidden'
                  | 'webhook_secret_missing'
                  | 'webhook_secret_invalid'
                  | 'not_found'
                  | 'invalid_request'
                  | 'payload_too_large'
                  | 'unsupported_media_type'
                  | 'invalid_trigger_type'
                  | 'missing_trigger_config'
                  | 'unknown_trigger_config'
                  | 'invalid_cron'
                  | 'dangling_entry'
                  | 'duplicate_node_id'
                  | 'invalid_node_type'
                  | 'missing_required_param'
                  | 'unknown_param'
                  | 'invalid_param_type'
                  | 'invalid_enum_value'
                  | 'invalid_output_schema'
                  | 'invalid_edge'
                  | 'dangling_reference'
                  | 'invalid_template'
                  | 'invalid_secret_ref'
                  | 'invalid_usage'
                  | 'invalid_input_schema'
                  | 'workflow_already_exists'
                  | 'workflow_changed'
                  | 'workflow_not_published'
                  | 'idempotency_key_reused'
                  | 'approval_already_decided'
                  | 'run_already_terminal'
                  | 'run_not_finished'
                  | 'bulk_action_active'
                  | 'bulk_count_changed'
                  | 'retention_unavailable'
                  | 'feature_disabled'
                  | 'rate_limited'
                  | 'queue_full'
                  | 'range_too_large'
                  | 'compile_failed'
                  | 'compile_upstream_failed'
                  | 'secrets_unavailable'
                  | 'secret_missing'
                  | 'webhook_signature_missing'
                  | 'webhook_signature_invalid'
                  | 'database_unavailable'
                  | 'database_busy'
                  | 'draining'
                  | 'internal_error';
                details?: {
                  code: string;
                  message: string;
                  path: string;
                }[];
                message: string;
              };
            };
          };
        };
        /** @description Default Response */
        422: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              error: {
                /** @enum {string} */
                code:
                  | 'unauthorized'
                  | 'forbidden'
                  | 'webhook_secret_missing'
                  | 'webhook_secret_invalid'
                  | 'not_found'
                  | 'invalid_request'
                  | 'payload_too_large'
                  | 'unsupported_media_type'
                  | 'invalid_trigger_type'
                  | 'missing_trigger_config'
                  | 'unknown_trigger_config'
                  | 'invalid_cron'
                  | 'dangling_entry'
                  | 'duplicate_node_id'
                  | 'invalid_node_type'
                  | 'missing_required_param'
                  | 'unknown_param'
                  | 'invalid_param_type'
                  | 'invalid_enum_value'
                  | 'invalid_output_schema'
                  | 'invalid_edge'
                  | 'dangling_reference'
                  | 'invalid_template'
                  | 'invalid_secret_ref'
                  | 'invalid_usage'
                  | 'invalid_input_schema'
                  | 'workflow_already_exists'
                  | 'workflow_changed'
                  | 'workflow_not_published'
                  | 'idempotency_key_reused'
                  | 'approval_already_decided'
                  | 'run_already_terminal'
                  | 'run_not_finished'
                  | 'bulk_action_active'
                  | 'bulk_count_changed'
                  | 'retention_unavailable'
                  | 'feature_disabled'
                  | 'rate_limited'
                  | 'queue_full'
                  | 'range_too_large'
                  | 'compile_failed'
                  | 'compile_upstream_failed'
                  | 'secrets_unavailable'
                  | 'secret_missing'
                  | 'webhook_signature_missing'
                  | 'webhook_signature_invalid'
                  | 'database_unavailable'
                  | 'database_busy'
                  | 'draining'
                  | 'internal_error';
                details?: {
                  code: string;
                  message: string;
                  path: string;
                }[];
                message: string;
              };
            };
          };
        };
        /** @description Default Response */
        429: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              error: {
                /** @enum {string} */
                code:
                  | 'unauthorized'
                  | 'forbidden'
                  | 'webhook_secret_missing'
                  | 'webhook_secret_invalid'
                  | 'not_found'
                  | 'invalid_request'
                  | 'payload_too_large'
                  | 'unsupported_media_type'
                  | 'invalid_trigger_type'
                  | 'missing_trigger_config'
                  | 'unknown_trigger_config'
                  | 'invalid_cron'
                  | 'dangling_entry'
                  | 'duplicate_node_id'
                  | 'invalid_node_type'
                  | 'missing_required_param'
                  | 'unknown_param'
                  | 'invalid_param_type'
                  | 'invalid_enum_value'
                  | 'invalid_output_schema'
                  | 'invalid_edge'
                  | 'dangling_reference'
                  | 'invalid_template'
                  | 'invalid_secret_ref'
                  | 'invalid_usage'
                  | 'invalid_input_schema'
                  | 'workflow_already_exists'
                  | 'workflow_changed'
                  | 'workflow_not_published'
                  | 'idempotency_key_reused'
                  | 'approval_already_decided'
                  | 'run_already_terminal'
                  | 'run_not_finished'
                  | 'bulk_action_active'
                  | 'bulk_count_changed'
                  | 'retention_unavailable'
                  | 'feature_disabled'
                  | 'rate_limited'
                  | 'queue_full'
                  | 'range_too_large'
                  | 'compile_failed'
                  | 'compile_upstream_failed'
                  | 'secrets_unavailable'
                  | 'secret_missing'
                  | 'webhook_signature_missing'
                  | 'webhook_signature_invalid'
                  | 'database_unavailable'
                  | 'database_busy'
                  | 'draining'
                  | 'internal_error';
                details?: {
                  code: string;
                  message: string;
                  path: string;
                }[];
                message: string;
              };
            };
          };
        };
        /** @description Default Response */
        500: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              error: {
                /** @enum {string} */
                code:
                  | 'unauthorized'
                  | 'forbidden'
                  | 'webhook_secret_missing'
                  | 'webhook_secret_invalid'
                  | 'not_found'
                  | 'invalid_request'
                  | 'payload_too_large'
                  | 'unsupported_media_type'
                  | 'invalid_trigger_type'
                  | 'missing_trigger_config'
                  | 'unknown_trigger_config'
                  | 'invalid_cron'
                  | 'dangling_entry'
                  | 'duplicate_node_id'
                  | 'invalid_node_type'
                  | 'missing_required_param'
                  | 'unknown_param'
                  | 'invalid_param_type'
                  | 'invalid_enum_value'
                  | 'invalid_output_schema'
                  | 'invalid_edge'
                  | 'dangling_reference'
                  | 'invalid_template'
                  | 'invalid_secret_ref'
                  | 'invalid_usage'
                  | 'invalid_input_schema'
                  | 'workflow_already_exists'
                  | 'workflow_changed'
                  | 'workflow_not_published'
                  | 'idempotency_key_reused'
                  | 'approval_already_decided'
                  | 'run_already_terminal'
                  | 'run_not_finished'
                  | 'bulk_action_active'
                  | 'bulk_count_changed'
                  | 'retention_unavailable'
                  | 'feature_disabled'
                  | 'rate_limited'
                  | 'queue_full'
                  | 'range_too_large'
                  | 'compile_failed'
                  | 'compile_upstream_failed'
                  | 'secrets_unavailable'
                  | 'secret_missing'
                  | 'webhook_signature_missing'
                  | 'webhook_signature_invalid'
                  | 'database_unavailable'
                  | 'database_busy'
                  | 'draining'
                  | 'internal_error';
                details?: {
                  code: string;
                  message: string;
                  path: string;
                }[];
                message: string;
              };
            };
          };
        };
        /** @description Default Response */
        503: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              error: {
                /** @enum {string} */
                code:
                  | 'unauthorized'
                  | 'forbidden'
                  | 'webhook_secret_missing'
                  | 'webhook_secret_invalid'
                  | 'not_found'
                  | 'invalid_request'
                  | 'payload_too_large'
                  | 'unsupported_media_type'
                  | 'invalid_trigger_type'
                  | 'missing_trigger_config'
                  | 'unknown_trigger_config'
                  | 'invalid_cron'
                  | 'dangling_entry'
                  | 'duplicate_node_id'
                  | 'invalid_node_type'
                  | 'missing_required_param'
                  | 'unknown_param'
                  | 'invalid_param_type'
                  | 'invalid_enum_value'
                  | 'invalid_output_schema'
                  | 'invalid_edge'
                  | 'dangling_reference'
                  | 'invalid_template'
                  | 'invalid_secret_ref'
                  | 'invalid_usage'
                  | 'invalid_input_schema'
                  | 'workflow_already_exists'
                  | 'workflow_changed'
                  | 'workflow_not_published'
                  | 'idempotency_key_reused'
                  | 'approval_already_decided'
                  | 'run_already_terminal'
                  | 'run_not_finished'
                  | 'bulk_action_active'
                  | 'bulk_count_changed'
                  | 'retention_unavailable'
                  | 'feature_disabled'
                  | 'rate_limited'
                  | 'queue_full'
                  | 'range_too_large'
                  | 'compile_failed'
                  | 'compile_upstream_failed'
                  | 'secrets_unavailable'
                  | 'secret_missing'
                  | 'webhook_signature_missing'
                  | 'webhook_signature_invalid'
                  | 'database_unavailable'
                  | 'database_busy'
                  | 'draining'
                  | 'internal_error';
                details?: {
                  code: string;
                  message: string;
                  path: string;
                }[];
                message: string;
              };
            };
          };
        };
      };
    };
    put?: never;
    post?: never;
    delete?: never;
    options?: never;
    head?: never;
    patch?: never;
    trace?: never;
  };
  '/bulk-actions/{bulkActionId}/stop': {
    parameters: {
      query?: never;
      header?: never;
      path?: never;
      cookie?: never;
    };
    get?: never;
    put?: never;
    /** @description Stops a bulk action: runs not yet worked are skipped. A run being worked finishes. */
    post: {
      parameters: {
        query?: never;
        header?: never;
        path: {
          bulkActionId: string;
        };
        cookie?: never;
      };
      requestBody?: never;
      responses: {
        /** @description Default Response */
        200: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              /** @enum {string} */
              action: 'cancel' | 'rerun';
              bulk_action_id: string;
              counts: {
                done: number;
                failed: number;
                pending: number;
                skipped: number;
              };
              /** Format: date-time */
              created_at: string;
              filter: {
                /** @description Only runs created at or after this time */
                createdFrom?: string & (unknown & unknown);
                /** @description Only runs created before this time */
                createdTo?: string & (unknown & unknown);
                /** @description Only runs that ended with this error.code */
                errorCode?: string;
                /** @description Only runs whose run_id starts with this */
                idPrefix?: string;
                /** @description Only runs in one of these statuses */
                status?: (
                  'queued' | 'running' | 'waiting_approval' | 'succeeded' | 'failed' | 'cancelled'
                )[];
                /**
                 * @description Only runs started this way
                 * @enum {string}
                 */
                trigger?: 'manual' | 'webhook' | 'schedule';
                /** @description Only runs of this workflow */
                workflowId?: string;
              };
              finished_at: string | null;
              /** @enum {string} */
              status: 'queued' | 'running' | 'done' | 'stopped';
              total: number;
              version: ('original' | 'current') | null;
            };
          };
        };
        /** @description Default Response */
        400: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              error: {
                /** @enum {string} */
                code:
                  | 'unauthorized'
                  | 'forbidden'
                  | 'webhook_secret_missing'
                  | 'webhook_secret_invalid'
                  | 'not_found'
                  | 'invalid_request'
                  | 'payload_too_large'
                  | 'unsupported_media_type'
                  | 'invalid_trigger_type'
                  | 'missing_trigger_config'
                  | 'unknown_trigger_config'
                  | 'invalid_cron'
                  | 'dangling_entry'
                  | 'duplicate_node_id'
                  | 'invalid_node_type'
                  | 'missing_required_param'
                  | 'unknown_param'
                  | 'invalid_param_type'
                  | 'invalid_enum_value'
                  | 'invalid_output_schema'
                  | 'invalid_edge'
                  | 'dangling_reference'
                  | 'invalid_template'
                  | 'invalid_secret_ref'
                  | 'invalid_usage'
                  | 'invalid_input_schema'
                  | 'workflow_already_exists'
                  | 'workflow_changed'
                  | 'workflow_not_published'
                  | 'idempotency_key_reused'
                  | 'approval_already_decided'
                  | 'run_already_terminal'
                  | 'run_not_finished'
                  | 'bulk_action_active'
                  | 'bulk_count_changed'
                  | 'retention_unavailable'
                  | 'feature_disabled'
                  | 'rate_limited'
                  | 'queue_full'
                  | 'range_too_large'
                  | 'compile_failed'
                  | 'compile_upstream_failed'
                  | 'secrets_unavailable'
                  | 'secret_missing'
                  | 'webhook_signature_missing'
                  | 'webhook_signature_invalid'
                  | 'database_unavailable'
                  | 'database_busy'
                  | 'draining'
                  | 'internal_error';
                details?: {
                  code: string;
                  message: string;
                  path: string;
                }[];
                message: string;
              };
            };
          };
        };
        /** @description Default Response */
        401: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              error: {
                /** @enum {string} */
                code:
                  | 'unauthorized'
                  | 'forbidden'
                  | 'webhook_secret_missing'
                  | 'webhook_secret_invalid'
                  | 'not_found'
                  | 'invalid_request'
                  | 'payload_too_large'
                  | 'unsupported_media_type'
                  | 'invalid_trigger_type'
                  | 'missing_trigger_config'
                  | 'unknown_trigger_config'
                  | 'invalid_cron'
                  | 'dangling_entry'
                  | 'duplicate_node_id'
                  | 'invalid_node_type'
                  | 'missing_required_param'
                  | 'unknown_param'
                  | 'invalid_param_type'
                  | 'invalid_enum_value'
                  | 'invalid_output_schema'
                  | 'invalid_edge'
                  | 'dangling_reference'
                  | 'invalid_template'
                  | 'invalid_secret_ref'
                  | 'invalid_usage'
                  | 'invalid_input_schema'
                  | 'workflow_already_exists'
                  | 'workflow_changed'
                  | 'workflow_not_published'
                  | 'idempotency_key_reused'
                  | 'approval_already_decided'
                  | 'run_already_terminal'
                  | 'run_not_finished'
                  | 'bulk_action_active'
                  | 'bulk_count_changed'
                  | 'retention_unavailable'
                  | 'feature_disabled'
                  | 'rate_limited'
                  | 'queue_full'
                  | 'range_too_large'
                  | 'compile_failed'
                  | 'compile_upstream_failed'
                  | 'secrets_unavailable'
                  | 'secret_missing'
                  | 'webhook_signature_missing'
                  | 'webhook_signature_invalid'
                  | 'database_unavailable'
                  | 'database_busy'
                  | 'draining'
                  | 'internal_error';
                details?: {
                  code: string;
                  message: string;
                  path: string;
                }[];
                message: string;
              };
            };
          };
        };
        /** @description Default Response */
        403: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              error: {
                /** @enum {string} */
                code:
                  | 'unauthorized'
                  | 'forbidden'
                  | 'webhook_secret_missing'
                  | 'webhook_secret_invalid'
                  | 'not_found'
                  | 'invalid_request'
                  | 'payload_too_large'
                  | 'unsupported_media_type'
                  | 'invalid_trigger_type'
                  | 'missing_trigger_config'
                  | 'unknown_trigger_config'
                  | 'invalid_cron'
                  | 'dangling_entry'
                  | 'duplicate_node_id'
                  | 'invalid_node_type'
                  | 'missing_required_param'
                  | 'unknown_param'
                  | 'invalid_param_type'
                  | 'invalid_enum_value'
                  | 'invalid_output_schema'
                  | 'invalid_edge'
                  | 'dangling_reference'
                  | 'invalid_template'
                  | 'invalid_secret_ref'
                  | 'invalid_usage'
                  | 'invalid_input_schema'
                  | 'workflow_already_exists'
                  | 'workflow_changed'
                  | 'workflow_not_published'
                  | 'idempotency_key_reused'
                  | 'approval_already_decided'
                  | 'run_already_terminal'
                  | 'run_not_finished'
                  | 'bulk_action_active'
                  | 'bulk_count_changed'
                  | 'retention_unavailable'
                  | 'feature_disabled'
                  | 'rate_limited'
                  | 'queue_full'
                  | 'range_too_large'
                  | 'compile_failed'
                  | 'compile_upstream_failed'
                  | 'secrets_unavailable'
                  | 'secret_missing'
                  | 'webhook_signature_missing'
                  | 'webhook_signature_invalid'
                  | 'database_unavailable'
                  | 'database_busy'
                  | 'draining'
                  | 'internal_error';
                details?: {
                  code: string;
                  message: string;
                  path: string;
                }[];
                message: string;
              };
            };
          };
        };
        /** @description Default Response */
        404: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              error: {
                /** @enum {string} */
                code:
                  | 'unauthorized'
                  | 'forbidden'
                  | 'webhook_secret_missing'
                  | 'webhook_secret_invalid'
                  | 'not_found'
                  | 'invalid_request'
                  | 'payload_too_large'
                  | 'unsupported_media_type'
                  | 'invalid_trigger_type'
                  | 'missing_trigger_config'
                  | 'unknown_trigger_config'
                  | 'invalid_cron'
                  | 'dangling_entry'
                  | 'duplicate_node_id'
                  | 'invalid_node_type'
                  | 'missing_required_param'
                  | 'unknown_param'
                  | 'invalid_param_type'
                  | 'invalid_enum_value'
                  | 'invalid_output_schema'
                  | 'invalid_edge'
                  | 'dangling_reference'
                  | 'invalid_template'
                  | 'invalid_secret_ref'
                  | 'invalid_usage'
                  | 'invalid_input_schema'
                  | 'workflow_already_exists'
                  | 'workflow_changed'
                  | 'workflow_not_published'
                  | 'idempotency_key_reused'
                  | 'approval_already_decided'
                  | 'run_already_terminal'
                  | 'run_not_finished'
                  | 'bulk_action_active'
                  | 'bulk_count_changed'
                  | 'retention_unavailable'
                  | 'feature_disabled'
                  | 'rate_limited'
                  | 'queue_full'
                  | 'range_too_large'
                  | 'compile_failed'
                  | 'compile_upstream_failed'
                  | 'secrets_unavailable'
                  | 'secret_missing'
                  | 'webhook_signature_missing'
                  | 'webhook_signature_invalid'
                  | 'database_unavailable'
                  | 'database_busy'
                  | 'draining'
                  | 'internal_error';
                details?: {
                  code: string;
                  message: string;
                  path: string;
                }[];
                message: string;
              };
            };
          };
        };
        /** @description Default Response */
        409: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              error: {
                /** @enum {string} */
                code:
                  | 'unauthorized'
                  | 'forbidden'
                  | 'webhook_secret_missing'
                  | 'webhook_secret_invalid'
                  | 'not_found'
                  | 'invalid_request'
                  | 'payload_too_large'
                  | 'unsupported_media_type'
                  | 'invalid_trigger_type'
                  | 'missing_trigger_config'
                  | 'unknown_trigger_config'
                  | 'invalid_cron'
                  | 'dangling_entry'
                  | 'duplicate_node_id'
                  | 'invalid_node_type'
                  | 'missing_required_param'
                  | 'unknown_param'
                  | 'invalid_param_type'
                  | 'invalid_enum_value'
                  | 'invalid_output_schema'
                  | 'invalid_edge'
                  | 'dangling_reference'
                  | 'invalid_template'
                  | 'invalid_secret_ref'
                  | 'invalid_usage'
                  | 'invalid_input_schema'
                  | 'workflow_already_exists'
                  | 'workflow_changed'
                  | 'workflow_not_published'
                  | 'idempotency_key_reused'
                  | 'approval_already_decided'
                  | 'run_already_terminal'
                  | 'run_not_finished'
                  | 'bulk_action_active'
                  | 'bulk_count_changed'
                  | 'retention_unavailable'
                  | 'feature_disabled'
                  | 'rate_limited'
                  | 'queue_full'
                  | 'range_too_large'
                  | 'compile_failed'
                  | 'compile_upstream_failed'
                  | 'secrets_unavailable'
                  | 'secret_missing'
                  | 'webhook_signature_missing'
                  | 'webhook_signature_invalid'
                  | 'database_unavailable'
                  | 'database_busy'
                  | 'draining'
                  | 'internal_error';
                details?: {
                  code: string;
                  message: string;
                  path: string;
                }[];
                message: string;
              };
            };
          };
        };
        /** @description Default Response */
        413: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              error: {
                /** @enum {string} */
                code:
                  | 'unauthorized'
                  | 'forbidden'
                  | 'webhook_secret_missing'
                  | 'webhook_secret_invalid'
                  | 'not_found'
                  | 'invalid_request'
                  | 'payload_too_large'
                  | 'unsupported_media_type'
                  | 'invalid_trigger_type'
                  | 'missing_trigger_config'
                  | 'unknown_trigger_config'
                  | 'invalid_cron'
                  | 'dangling_entry'
                  | 'duplicate_node_id'
                  | 'invalid_node_type'
                  | 'missing_required_param'
                  | 'unknown_param'
                  | 'invalid_param_type'
                  | 'invalid_enum_value'
                  | 'invalid_output_schema'
                  | 'invalid_edge'
                  | 'dangling_reference'
                  | 'invalid_template'
                  | 'invalid_secret_ref'
                  | 'invalid_usage'
                  | 'invalid_input_schema'
                  | 'workflow_already_exists'
                  | 'workflow_changed'
                  | 'workflow_not_published'
                  | 'idempotency_key_reused'
                  | 'approval_already_decided'
                  | 'run_already_terminal'
                  | 'run_not_finished'
                  | 'bulk_action_active'
                  | 'bulk_count_changed'
                  | 'retention_unavailable'
                  | 'feature_disabled'
                  | 'rate_limited'
                  | 'queue_full'
                  | 'range_too_large'
                  | 'compile_failed'
                  | 'compile_upstream_failed'
                  | 'secrets_unavailable'
                  | 'secret_missing'
                  | 'webhook_signature_missing'
                  | 'webhook_signature_invalid'
                  | 'database_unavailable'
                  | 'database_busy'
                  | 'draining'
                  | 'internal_error';
                details?: {
                  code: string;
                  message: string;
                  path: string;
                }[];
                message: string;
              };
            };
          };
        };
        /** @description Default Response */
        415: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              error: {
                /** @enum {string} */
                code:
                  | 'unauthorized'
                  | 'forbidden'
                  | 'webhook_secret_missing'
                  | 'webhook_secret_invalid'
                  | 'not_found'
                  | 'invalid_request'
                  | 'payload_too_large'
                  | 'unsupported_media_type'
                  | 'invalid_trigger_type'
                  | 'missing_trigger_config'
                  | 'unknown_trigger_config'
                  | 'invalid_cron'
                  | 'dangling_entry'
                  | 'duplicate_node_id'
                  | 'invalid_node_type'
                  | 'missing_required_param'
                  | 'unknown_param'
                  | 'invalid_param_type'
                  | 'invalid_enum_value'
                  | 'invalid_output_schema'
                  | 'invalid_edge'
                  | 'dangling_reference'
                  | 'invalid_template'
                  | 'invalid_secret_ref'
                  | 'invalid_usage'
                  | 'invalid_input_schema'
                  | 'workflow_already_exists'
                  | 'workflow_changed'
                  | 'workflow_not_published'
                  | 'idempotency_key_reused'
                  | 'approval_already_decided'
                  | 'run_already_terminal'
                  | 'run_not_finished'
                  | 'bulk_action_active'
                  | 'bulk_count_changed'
                  | 'retention_unavailable'
                  | 'feature_disabled'
                  | 'rate_limited'
                  | 'queue_full'
                  | 'range_too_large'
                  | 'compile_failed'
                  | 'compile_upstream_failed'
                  | 'secrets_unavailable'
                  | 'secret_missing'
                  | 'webhook_signature_missing'
                  | 'webhook_signature_invalid'
                  | 'database_unavailable'
                  | 'database_busy'
                  | 'draining'
                  | 'internal_error';
                details?: {
                  code: string;
                  message: string;
                  path: string;
                }[];
                message: string;
              };
            };
          };
        };
        /** @description Default Response */
        422: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              error: {
                /** @enum {string} */
                code:
                  | 'unauthorized'
                  | 'forbidden'
                  | 'webhook_secret_missing'
                  | 'webhook_secret_invalid'
                  | 'not_found'
                  | 'invalid_request'
                  | 'payload_too_large'
                  | 'unsupported_media_type'
                  | 'invalid_trigger_type'
                  | 'missing_trigger_config'
                  | 'unknown_trigger_config'
                  | 'invalid_cron'
                  | 'dangling_entry'
                  | 'duplicate_node_id'
                  | 'invalid_node_type'
                  | 'missing_required_param'
                  | 'unknown_param'
                  | 'invalid_param_type'
                  | 'invalid_enum_value'
                  | 'invalid_output_schema'
                  | 'invalid_edge'
                  | 'dangling_reference'
                  | 'invalid_template'
                  | 'invalid_secret_ref'
                  | 'invalid_usage'
                  | 'invalid_input_schema'
                  | 'workflow_already_exists'
                  | 'workflow_changed'
                  | 'workflow_not_published'
                  | 'idempotency_key_reused'
                  | 'approval_already_decided'
                  | 'run_already_terminal'
                  | 'run_not_finished'
                  | 'bulk_action_active'
                  | 'bulk_count_changed'
                  | 'retention_unavailable'
                  | 'feature_disabled'
                  | 'rate_limited'
                  | 'queue_full'
                  | 'range_too_large'
                  | 'compile_failed'
                  | 'compile_upstream_failed'
                  | 'secrets_unavailable'
                  | 'secret_missing'
                  | 'webhook_signature_missing'
                  | 'webhook_signature_invalid'
                  | 'database_unavailable'
                  | 'database_busy'
                  | 'draining'
                  | 'internal_error';
                details?: {
                  code: string;
                  message: string;
                  path: string;
                }[];
                message: string;
              };
            };
          };
        };
        /** @description Default Response */
        429: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              error: {
                /** @enum {string} */
                code:
                  | 'unauthorized'
                  | 'forbidden'
                  | 'webhook_secret_missing'
                  | 'webhook_secret_invalid'
                  | 'not_found'
                  | 'invalid_request'
                  | 'payload_too_large'
                  | 'unsupported_media_type'
                  | 'invalid_trigger_type'
                  | 'missing_trigger_config'
                  | 'unknown_trigger_config'
                  | 'invalid_cron'
                  | 'dangling_entry'
                  | 'duplicate_node_id'
                  | 'invalid_node_type'
                  | 'missing_required_param'
                  | 'unknown_param'
                  | 'invalid_param_type'
                  | 'invalid_enum_value'
                  | 'invalid_output_schema'
                  | 'invalid_edge'
                  | 'dangling_reference'
                  | 'invalid_template'
                  | 'invalid_secret_ref'
                  | 'invalid_usage'
                  | 'invalid_input_schema'
                  | 'workflow_already_exists'
                  | 'workflow_changed'
                  | 'workflow_not_published'
                  | 'idempotency_key_reused'
                  | 'approval_already_decided'
                  | 'run_already_terminal'
                  | 'run_not_finished'
                  | 'bulk_action_active'
                  | 'bulk_count_changed'
                  | 'retention_unavailable'
                  | 'feature_disabled'
                  | 'rate_limited'
                  | 'queue_full'
                  | 'range_too_large'
                  | 'compile_failed'
                  | 'compile_upstream_failed'
                  | 'secrets_unavailable'
                  | 'secret_missing'
                  | 'webhook_signature_missing'
                  | 'webhook_signature_invalid'
                  | 'database_unavailable'
                  | 'database_busy'
                  | 'draining'
                  | 'internal_error';
                details?: {
                  code: string;
                  message: string;
                  path: string;
                }[];
                message: string;
              };
            };
          };
        };
        /** @description Default Response */
        500: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              error: {
                /** @enum {string} */
                code:
                  | 'unauthorized'
                  | 'forbidden'
                  | 'webhook_secret_missing'
                  | 'webhook_secret_invalid'
                  | 'not_found'
                  | 'invalid_request'
                  | 'payload_too_large'
                  | 'unsupported_media_type'
                  | 'invalid_trigger_type'
                  | 'missing_trigger_config'
                  | 'unknown_trigger_config'
                  | 'invalid_cron'
                  | 'dangling_entry'
                  | 'duplicate_node_id'
                  | 'invalid_node_type'
                  | 'missing_required_param'
                  | 'unknown_param'
                  | 'invalid_param_type'
                  | 'invalid_enum_value'
                  | 'invalid_output_schema'
                  | 'invalid_edge'
                  | 'dangling_reference'
                  | 'invalid_template'
                  | 'invalid_secret_ref'
                  | 'invalid_usage'
                  | 'invalid_input_schema'
                  | 'workflow_already_exists'
                  | 'workflow_changed'
                  | 'workflow_not_published'
                  | 'idempotency_key_reused'
                  | 'approval_already_decided'
                  | 'run_already_terminal'
                  | 'run_not_finished'
                  | 'bulk_action_active'
                  | 'bulk_count_changed'
                  | 'retention_unavailable'
                  | 'feature_disabled'
                  | 'rate_limited'
                  | 'queue_full'
                  | 'range_too_large'
                  | 'compile_failed'
                  | 'compile_upstream_failed'
                  | 'secrets_unavailable'
                  | 'secret_missing'
                  | 'webhook_signature_missing'
                  | 'webhook_signature_invalid'
                  | 'database_unavailable'
                  | 'database_busy'
                  | 'draining'
                  | 'internal_error';
                details?: {
                  code: string;
                  message: string;
                  path: string;
                }[];
                message: string;
              };
            };
          };
        };
        /** @description Default Response */
        503: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              error: {
                /** @enum {string} */
                code:
                  | 'unauthorized'
                  | 'forbidden'
                  | 'webhook_secret_missing'
                  | 'webhook_secret_invalid'
                  | 'not_found'
                  | 'invalid_request'
                  | 'payload_too_large'
                  | 'unsupported_media_type'
                  | 'invalid_trigger_type'
                  | 'missing_trigger_config'
                  | 'unknown_trigger_config'
                  | 'invalid_cron'
                  | 'dangling_entry'
                  | 'duplicate_node_id'
                  | 'invalid_node_type'
                  | 'missing_required_param'
                  | 'unknown_param'
                  | 'invalid_param_type'
                  | 'invalid_enum_value'
                  | 'invalid_output_schema'
                  | 'invalid_edge'
                  | 'dangling_reference'
                  | 'invalid_template'
                  | 'invalid_secret_ref'
                  | 'invalid_usage'
                  | 'invalid_input_schema'
                  | 'workflow_already_exists'
                  | 'workflow_changed'
                  | 'workflow_not_published'
                  | 'idempotency_key_reused'
                  | 'approval_already_decided'
                  | 'run_already_terminal'
                  | 'run_not_finished'
                  | 'bulk_action_active'
                  | 'bulk_count_changed'
                  | 'retention_unavailable'
                  | 'feature_disabled'
                  | 'rate_limited'
                  | 'queue_full'
                  | 'range_too_large'
                  | 'compile_failed'
                  | 'compile_upstream_failed'
                  | 'secrets_unavailable'
                  | 'secret_missing'
                  | 'webhook_signature_missing'
                  | 'webhook_signature_invalid'
                  | 'database_unavailable'
                  | 'database_busy'
                  | 'draining'
                  | 'internal_error';
                details?: {
                  code: string;
                  message: string;
                  path: string;
                }[];
                message: string;
              };
            };
          };
        };
      };
    };
    delete?: never;
    options?: never;
    head?: never;
    patch?: never;
    trace?: never;
  };
  '/bulk-actions/cancel': {
    parameters: {
      query?: never;
      header?: never;
      path?: never;
      cookie?: never;
    };
    get?: never;
    put?: never;
    /** @description Cancels every live run the filter matches (the GET /runs filters), in the background, as POST /runs/{runId}/cancel would. The set is fixed when asked. */
    post: {
      parameters: {
        query?: never;
        header?: never;
        path?: never;
        cookie?: never;
      };
      requestBody: {
        content: {
          'application/json': {
            /** @enum {boolean} */
            confirm: true;
            /** @description Refuse with 409 bulk_count_changed unless the filter matches exactly this many runs */
            expected_count?: number;
            filter: {
              /** @description Only runs created at or after this time */
              createdFrom?: string & (unknown & unknown);
              /** @description Only runs created before this time */
              createdTo?: string & (unknown & unknown);
              /** @description Only runs that ended with this error.code */
              errorCode?: string;
              /** @description Only runs whose run_id starts with this */
              idPrefix?: string;
              /** @description Only runs in one of these statuses */
              status?: (
                'queued' | 'running' | 'waiting_approval' | 'succeeded' | 'failed' | 'cancelled'
              )[];
              /**
               * @description Only runs started this way
               * @enum {string}
               */
              trigger?: 'manual' | 'webhook' | 'schedule';
              /** @description Only runs of this workflow */
              workflowId?: string;
            };
          };
        };
      };
      responses: {
        /** @description Default Response */
        202: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              /** @enum {string} */
              action: 'cancel' | 'rerun';
              bulk_action_id: string;
              /** @enum {string} */
              status: 'queued' | 'running' | 'done' | 'stopped';
              total: number;
            };
          };
        };
        /** @description Default Response */
        400: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              error: {
                /** @enum {string} */
                code:
                  | 'unauthorized'
                  | 'forbidden'
                  | 'webhook_secret_missing'
                  | 'webhook_secret_invalid'
                  | 'not_found'
                  | 'invalid_request'
                  | 'payload_too_large'
                  | 'unsupported_media_type'
                  | 'invalid_trigger_type'
                  | 'missing_trigger_config'
                  | 'unknown_trigger_config'
                  | 'invalid_cron'
                  | 'dangling_entry'
                  | 'duplicate_node_id'
                  | 'invalid_node_type'
                  | 'missing_required_param'
                  | 'unknown_param'
                  | 'invalid_param_type'
                  | 'invalid_enum_value'
                  | 'invalid_output_schema'
                  | 'invalid_edge'
                  | 'dangling_reference'
                  | 'invalid_template'
                  | 'invalid_secret_ref'
                  | 'invalid_usage'
                  | 'invalid_input_schema'
                  | 'workflow_already_exists'
                  | 'workflow_changed'
                  | 'workflow_not_published'
                  | 'idempotency_key_reused'
                  | 'approval_already_decided'
                  | 'run_already_terminal'
                  | 'run_not_finished'
                  | 'bulk_action_active'
                  | 'bulk_count_changed'
                  | 'retention_unavailable'
                  | 'feature_disabled'
                  | 'rate_limited'
                  | 'queue_full'
                  | 'range_too_large'
                  | 'compile_failed'
                  | 'compile_upstream_failed'
                  | 'secrets_unavailable'
                  | 'secret_missing'
                  | 'webhook_signature_missing'
                  | 'webhook_signature_invalid'
                  | 'database_unavailable'
                  | 'database_busy'
                  | 'draining'
                  | 'internal_error';
                details?: {
                  code: string;
                  message: string;
                  path: string;
                }[];
                message: string;
              };
            };
          };
        };
        /** @description Default Response */
        401: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              error: {
                /** @enum {string} */
                code:
                  | 'unauthorized'
                  | 'forbidden'
                  | 'webhook_secret_missing'
                  | 'webhook_secret_invalid'
                  | 'not_found'
                  | 'invalid_request'
                  | 'payload_too_large'
                  | 'unsupported_media_type'
                  | 'invalid_trigger_type'
                  | 'missing_trigger_config'
                  | 'unknown_trigger_config'
                  | 'invalid_cron'
                  | 'dangling_entry'
                  | 'duplicate_node_id'
                  | 'invalid_node_type'
                  | 'missing_required_param'
                  | 'unknown_param'
                  | 'invalid_param_type'
                  | 'invalid_enum_value'
                  | 'invalid_output_schema'
                  | 'invalid_edge'
                  | 'dangling_reference'
                  | 'invalid_template'
                  | 'invalid_secret_ref'
                  | 'invalid_usage'
                  | 'invalid_input_schema'
                  | 'workflow_already_exists'
                  | 'workflow_changed'
                  | 'workflow_not_published'
                  | 'idempotency_key_reused'
                  | 'approval_already_decided'
                  | 'run_already_terminal'
                  | 'run_not_finished'
                  | 'bulk_action_active'
                  | 'bulk_count_changed'
                  | 'retention_unavailable'
                  | 'feature_disabled'
                  | 'rate_limited'
                  | 'queue_full'
                  | 'range_too_large'
                  | 'compile_failed'
                  | 'compile_upstream_failed'
                  | 'secrets_unavailable'
                  | 'secret_missing'
                  | 'webhook_signature_missing'
                  | 'webhook_signature_invalid'
                  | 'database_unavailable'
                  | 'database_busy'
                  | 'draining'
                  | 'internal_error';
                details?: {
                  code: string;
                  message: string;
                  path: string;
                }[];
                message: string;
              };
            };
          };
        };
        /** @description Default Response */
        403: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              error: {
                /** @enum {string} */
                code:
                  | 'unauthorized'
                  | 'forbidden'
                  | 'webhook_secret_missing'
                  | 'webhook_secret_invalid'
                  | 'not_found'
                  | 'invalid_request'
                  | 'payload_too_large'
                  | 'unsupported_media_type'
                  | 'invalid_trigger_type'
                  | 'missing_trigger_config'
                  | 'unknown_trigger_config'
                  | 'invalid_cron'
                  | 'dangling_entry'
                  | 'duplicate_node_id'
                  | 'invalid_node_type'
                  | 'missing_required_param'
                  | 'unknown_param'
                  | 'invalid_param_type'
                  | 'invalid_enum_value'
                  | 'invalid_output_schema'
                  | 'invalid_edge'
                  | 'dangling_reference'
                  | 'invalid_template'
                  | 'invalid_secret_ref'
                  | 'invalid_usage'
                  | 'invalid_input_schema'
                  | 'workflow_already_exists'
                  | 'workflow_changed'
                  | 'workflow_not_published'
                  | 'idempotency_key_reused'
                  | 'approval_already_decided'
                  | 'run_already_terminal'
                  | 'run_not_finished'
                  | 'bulk_action_active'
                  | 'bulk_count_changed'
                  | 'retention_unavailable'
                  | 'feature_disabled'
                  | 'rate_limited'
                  | 'queue_full'
                  | 'range_too_large'
                  | 'compile_failed'
                  | 'compile_upstream_failed'
                  | 'secrets_unavailable'
                  | 'secret_missing'
                  | 'webhook_signature_missing'
                  | 'webhook_signature_invalid'
                  | 'database_unavailable'
                  | 'database_busy'
                  | 'draining'
                  | 'internal_error';
                details?: {
                  code: string;
                  message: string;
                  path: string;
                }[];
                message: string;
              };
            };
          };
        };
        /** @description Default Response */
        404: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              error: {
                /** @enum {string} */
                code:
                  | 'unauthorized'
                  | 'forbidden'
                  | 'webhook_secret_missing'
                  | 'webhook_secret_invalid'
                  | 'not_found'
                  | 'invalid_request'
                  | 'payload_too_large'
                  | 'unsupported_media_type'
                  | 'invalid_trigger_type'
                  | 'missing_trigger_config'
                  | 'unknown_trigger_config'
                  | 'invalid_cron'
                  | 'dangling_entry'
                  | 'duplicate_node_id'
                  | 'invalid_node_type'
                  | 'missing_required_param'
                  | 'unknown_param'
                  | 'invalid_param_type'
                  | 'invalid_enum_value'
                  | 'invalid_output_schema'
                  | 'invalid_edge'
                  | 'dangling_reference'
                  | 'invalid_template'
                  | 'invalid_secret_ref'
                  | 'invalid_usage'
                  | 'invalid_input_schema'
                  | 'workflow_already_exists'
                  | 'workflow_changed'
                  | 'workflow_not_published'
                  | 'idempotency_key_reused'
                  | 'approval_already_decided'
                  | 'run_already_terminal'
                  | 'run_not_finished'
                  | 'bulk_action_active'
                  | 'bulk_count_changed'
                  | 'retention_unavailable'
                  | 'feature_disabled'
                  | 'rate_limited'
                  | 'queue_full'
                  | 'range_too_large'
                  | 'compile_failed'
                  | 'compile_upstream_failed'
                  | 'secrets_unavailable'
                  | 'secret_missing'
                  | 'webhook_signature_missing'
                  | 'webhook_signature_invalid'
                  | 'database_unavailable'
                  | 'database_busy'
                  | 'draining'
                  | 'internal_error';
                details?: {
                  code: string;
                  message: string;
                  path: string;
                }[];
                message: string;
              };
            };
          };
        };
        /** @description Default Response */
        409: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              error: {
                /** @enum {string} */
                code:
                  | 'unauthorized'
                  | 'forbidden'
                  | 'webhook_secret_missing'
                  | 'webhook_secret_invalid'
                  | 'not_found'
                  | 'invalid_request'
                  | 'payload_too_large'
                  | 'unsupported_media_type'
                  | 'invalid_trigger_type'
                  | 'missing_trigger_config'
                  | 'unknown_trigger_config'
                  | 'invalid_cron'
                  | 'dangling_entry'
                  | 'duplicate_node_id'
                  | 'invalid_node_type'
                  | 'missing_required_param'
                  | 'unknown_param'
                  | 'invalid_param_type'
                  | 'invalid_enum_value'
                  | 'invalid_output_schema'
                  | 'invalid_edge'
                  | 'dangling_reference'
                  | 'invalid_template'
                  | 'invalid_secret_ref'
                  | 'invalid_usage'
                  | 'invalid_input_schema'
                  | 'workflow_already_exists'
                  | 'workflow_changed'
                  | 'workflow_not_published'
                  | 'idempotency_key_reused'
                  | 'approval_already_decided'
                  | 'run_already_terminal'
                  | 'run_not_finished'
                  | 'bulk_action_active'
                  | 'bulk_count_changed'
                  | 'retention_unavailable'
                  | 'feature_disabled'
                  | 'rate_limited'
                  | 'queue_full'
                  | 'range_too_large'
                  | 'compile_failed'
                  | 'compile_upstream_failed'
                  | 'secrets_unavailable'
                  | 'secret_missing'
                  | 'webhook_signature_missing'
                  | 'webhook_signature_invalid'
                  | 'database_unavailable'
                  | 'database_busy'
                  | 'draining'
                  | 'internal_error';
                details?: {
                  code: string;
                  message: string;
                  path: string;
                }[];
                message: string;
              };
            };
          };
        };
        /** @description Default Response */
        413: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              error: {
                /** @enum {string} */
                code:
                  | 'unauthorized'
                  | 'forbidden'
                  | 'webhook_secret_missing'
                  | 'webhook_secret_invalid'
                  | 'not_found'
                  | 'invalid_request'
                  | 'payload_too_large'
                  | 'unsupported_media_type'
                  | 'invalid_trigger_type'
                  | 'missing_trigger_config'
                  | 'unknown_trigger_config'
                  | 'invalid_cron'
                  | 'dangling_entry'
                  | 'duplicate_node_id'
                  | 'invalid_node_type'
                  | 'missing_required_param'
                  | 'unknown_param'
                  | 'invalid_param_type'
                  | 'invalid_enum_value'
                  | 'invalid_output_schema'
                  | 'invalid_edge'
                  | 'dangling_reference'
                  | 'invalid_template'
                  | 'invalid_secret_ref'
                  | 'invalid_usage'
                  | 'invalid_input_schema'
                  | 'workflow_already_exists'
                  | 'workflow_changed'
                  | 'workflow_not_published'
                  | 'idempotency_key_reused'
                  | 'approval_already_decided'
                  | 'run_already_terminal'
                  | 'run_not_finished'
                  | 'bulk_action_active'
                  | 'bulk_count_changed'
                  | 'retention_unavailable'
                  | 'feature_disabled'
                  | 'rate_limited'
                  | 'queue_full'
                  | 'range_too_large'
                  | 'compile_failed'
                  | 'compile_upstream_failed'
                  | 'secrets_unavailable'
                  | 'secret_missing'
                  | 'webhook_signature_missing'
                  | 'webhook_signature_invalid'
                  | 'database_unavailable'
                  | 'database_busy'
                  | 'draining'
                  | 'internal_error';
                details?: {
                  code: string;
                  message: string;
                  path: string;
                }[];
                message: string;
              };
            };
          };
        };
        /** @description Default Response */
        415: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              error: {
                /** @enum {string} */
                code:
                  | 'unauthorized'
                  | 'forbidden'
                  | 'webhook_secret_missing'
                  | 'webhook_secret_invalid'
                  | 'not_found'
                  | 'invalid_request'
                  | 'payload_too_large'
                  | 'unsupported_media_type'
                  | 'invalid_trigger_type'
                  | 'missing_trigger_config'
                  | 'unknown_trigger_config'
                  | 'invalid_cron'
                  | 'dangling_entry'
                  | 'duplicate_node_id'
                  | 'invalid_node_type'
                  | 'missing_required_param'
                  | 'unknown_param'
                  | 'invalid_param_type'
                  | 'invalid_enum_value'
                  | 'invalid_output_schema'
                  | 'invalid_edge'
                  | 'dangling_reference'
                  | 'invalid_template'
                  | 'invalid_secret_ref'
                  | 'invalid_usage'
                  | 'invalid_input_schema'
                  | 'workflow_already_exists'
                  | 'workflow_changed'
                  | 'workflow_not_published'
                  | 'idempotency_key_reused'
                  | 'approval_already_decided'
                  | 'run_already_terminal'
                  | 'run_not_finished'
                  | 'bulk_action_active'
                  | 'bulk_count_changed'
                  | 'retention_unavailable'
                  | 'feature_disabled'
                  | 'rate_limited'
                  | 'queue_full'
                  | 'range_too_large'
                  | 'compile_failed'
                  | 'compile_upstream_failed'
                  | 'secrets_unavailable'
                  | 'secret_missing'
                  | 'webhook_signature_missing'
                  | 'webhook_signature_invalid'
                  | 'database_unavailable'
                  | 'database_busy'
                  | 'draining'
                  | 'internal_error';
                details?: {
                  code: string;
                  message: string;
                  path: string;
                }[];
                message: string;
              };
            };
          };
        };
        /** @description Default Response */
        422: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              error: {
                /** @enum {string} */
                code:
                  | 'unauthorized'
                  | 'forbidden'
                  | 'webhook_secret_missing'
                  | 'webhook_secret_invalid'
                  | 'not_found'
                  | 'invalid_request'
                  | 'payload_too_large'
                  | 'unsupported_media_type'
                  | 'invalid_trigger_type'
                  | 'missing_trigger_config'
                  | 'unknown_trigger_config'
                  | 'invalid_cron'
                  | 'dangling_entry'
                  | 'duplicate_node_id'
                  | 'invalid_node_type'
                  | 'missing_required_param'
                  | 'unknown_param'
                  | 'invalid_param_type'
                  | 'invalid_enum_value'
                  | 'invalid_output_schema'
                  | 'invalid_edge'
                  | 'dangling_reference'
                  | 'invalid_template'
                  | 'invalid_secret_ref'
                  | 'invalid_usage'
                  | 'invalid_input_schema'
                  | 'workflow_already_exists'
                  | 'workflow_changed'
                  | 'workflow_not_published'
                  | 'idempotency_key_reused'
                  | 'approval_already_decided'
                  | 'run_already_terminal'
                  | 'run_not_finished'
                  | 'bulk_action_active'
                  | 'bulk_count_changed'
                  | 'retention_unavailable'
                  | 'feature_disabled'
                  | 'rate_limited'
                  | 'queue_full'
                  | 'range_too_large'
                  | 'compile_failed'
                  | 'compile_upstream_failed'
                  | 'secrets_unavailable'
                  | 'secret_missing'
                  | 'webhook_signature_missing'
                  | 'webhook_signature_invalid'
                  | 'database_unavailable'
                  | 'database_busy'
                  | 'draining'
                  | 'internal_error';
                details?: {
                  code: string;
                  message: string;
                  path: string;
                }[];
                message: string;
              };
            };
          };
        };
        /** @description Default Response */
        429: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              error: {
                /** @enum {string} */
                code:
                  | 'unauthorized'
                  | 'forbidden'
                  | 'webhook_secret_missing'
                  | 'webhook_secret_invalid'
                  | 'not_found'
                  | 'invalid_request'
                  | 'payload_too_large'
                  | 'unsupported_media_type'
                  | 'invalid_trigger_type'
                  | 'missing_trigger_config'
                  | 'unknown_trigger_config'
                  | 'invalid_cron'
                  | 'dangling_entry'
                  | 'duplicate_node_id'
                  | 'invalid_node_type'
                  | 'missing_required_param'
                  | 'unknown_param'
                  | 'invalid_param_type'
                  | 'invalid_enum_value'
                  | 'invalid_output_schema'
                  | 'invalid_edge'
                  | 'dangling_reference'
                  | 'invalid_template'
                  | 'invalid_secret_ref'
                  | 'invalid_usage'
                  | 'invalid_input_schema'
                  | 'workflow_already_exists'
                  | 'workflow_changed'
                  | 'workflow_not_published'
                  | 'idempotency_key_reused'
                  | 'approval_already_decided'
                  | 'run_already_terminal'
                  | 'run_not_finished'
                  | 'bulk_action_active'
                  | 'bulk_count_changed'
                  | 'retention_unavailable'
                  | 'feature_disabled'
                  | 'rate_limited'
                  | 'queue_full'
                  | 'range_too_large'
                  | 'compile_failed'
                  | 'compile_upstream_failed'
                  | 'secrets_unavailable'
                  | 'secret_missing'
                  | 'webhook_signature_missing'
                  | 'webhook_signature_invalid'
                  | 'database_unavailable'
                  | 'database_busy'
                  | 'draining'
                  | 'internal_error';
                details?: {
                  code: string;
                  message: string;
                  path: string;
                }[];
                message: string;
              };
            };
          };
        };
        /** @description Default Response */
        500: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              error: {
                /** @enum {string} */
                code:
                  | 'unauthorized'
                  | 'forbidden'
                  | 'webhook_secret_missing'
                  | 'webhook_secret_invalid'
                  | 'not_found'
                  | 'invalid_request'
                  | 'payload_too_large'
                  | 'unsupported_media_type'
                  | 'invalid_trigger_type'
                  | 'missing_trigger_config'
                  | 'unknown_trigger_config'
                  | 'invalid_cron'
                  | 'dangling_entry'
                  | 'duplicate_node_id'
                  | 'invalid_node_type'
                  | 'missing_required_param'
                  | 'unknown_param'
                  | 'invalid_param_type'
                  | 'invalid_enum_value'
                  | 'invalid_output_schema'
                  | 'invalid_edge'
                  | 'dangling_reference'
                  | 'invalid_template'
                  | 'invalid_secret_ref'
                  | 'invalid_usage'
                  | 'invalid_input_schema'
                  | 'workflow_already_exists'
                  | 'workflow_changed'
                  | 'workflow_not_published'
                  | 'idempotency_key_reused'
                  | 'approval_already_decided'
                  | 'run_already_terminal'
                  | 'run_not_finished'
                  | 'bulk_action_active'
                  | 'bulk_count_changed'
                  | 'retention_unavailable'
                  | 'feature_disabled'
                  | 'rate_limited'
                  | 'queue_full'
                  | 'range_too_large'
                  | 'compile_failed'
                  | 'compile_upstream_failed'
                  | 'secrets_unavailable'
                  | 'secret_missing'
                  | 'webhook_signature_missing'
                  | 'webhook_signature_invalid'
                  | 'database_unavailable'
                  | 'database_busy'
                  | 'draining'
                  | 'internal_error';
                details?: {
                  code: string;
                  message: string;
                  path: string;
                }[];
                message: string;
              };
            };
          };
        };
        /** @description Default Response */
        503: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              error: {
                /** @enum {string} */
                code:
                  | 'unauthorized'
                  | 'forbidden'
                  | 'webhook_secret_missing'
                  | 'webhook_secret_invalid'
                  | 'not_found'
                  | 'invalid_request'
                  | 'payload_too_large'
                  | 'unsupported_media_type'
                  | 'invalid_trigger_type'
                  | 'missing_trigger_config'
                  | 'unknown_trigger_config'
                  | 'invalid_cron'
                  | 'dangling_entry'
                  | 'duplicate_node_id'
                  | 'invalid_node_type'
                  | 'missing_required_param'
                  | 'unknown_param'
                  | 'invalid_param_type'
                  | 'invalid_enum_value'
                  | 'invalid_output_schema'
                  | 'invalid_edge'
                  | 'dangling_reference'
                  | 'invalid_template'
                  | 'invalid_secret_ref'
                  | 'invalid_usage'
                  | 'invalid_input_schema'
                  | 'workflow_already_exists'
                  | 'workflow_changed'
                  | 'workflow_not_published'
                  | 'idempotency_key_reused'
                  | 'approval_already_decided'
                  | 'run_already_terminal'
                  | 'run_not_finished'
                  | 'bulk_action_active'
                  | 'bulk_count_changed'
                  | 'retention_unavailable'
                  | 'feature_disabled'
                  | 'rate_limited'
                  | 'queue_full'
                  | 'range_too_large'
                  | 'compile_failed'
                  | 'compile_upstream_failed'
                  | 'secrets_unavailable'
                  | 'secret_missing'
                  | 'webhook_signature_missing'
                  | 'webhook_signature_invalid'
                  | 'database_unavailable'
                  | 'database_busy'
                  | 'draining'
                  | 'internal_error';
                details?: {
                  code: string;
                  message: string;
                  path: string;
                }[];
                message: string;
              };
            };
          };
        };
      };
    };
    delete?: never;
    options?: never;
    head?: never;
    patch?: never;
    trace?: never;
  };
  '/bulk-actions/rerun': {
    parameters: {
      query?: never;
      header?: never;
      path?: never;
      cookie?: never;
    };
    get?: never;
    put?: never;
    /** @description Re-runs every finished run the filter matches, in the background, each as POST /runs/{runId}/rerun would with its own input. Side effects may happen again. */
    post: {
      parameters: {
        query?: never;
        header?: never;
        path?: never;
        cookie?: never;
      };
      requestBody: {
        content: {
          'application/json': {
            /** @enum {boolean} */
            confirm: true;
            /** @description Refuse with 409 bulk_count_changed unless the filter matches exactly this many runs */
            expected_count?: number;
            filter: {
              /** @description Only runs created at or after this time */
              createdFrom?: string & (unknown & unknown);
              /** @description Only runs created before this time */
              createdTo?: string & (unknown & unknown);
              /** @description Only runs that ended with this error.code */
              errorCode?: string;
              /** @description Only runs whose run_id starts with this */
              idPrefix?: string;
              /** @description Only runs in one of these statuses */
              status?: (
                'queued' | 'running' | 'waiting_approval' | 'succeeded' | 'failed' | 'cancelled'
              )[];
              /**
               * @description Only runs started this way
               * @enum {string}
               */
              trigger?: 'manual' | 'webhook' | 'schedule';
              /** @description Only runs of this workflow */
              workflowId?: string;
            };
            /**
             * @default original
             * @enum {string}
             */
            version?: 'original' | 'current';
          };
        };
      };
      responses: {
        /** @description Default Response */
        202: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              /** @enum {string} */
              action: 'cancel' | 'rerun';
              bulk_action_id: string;
              /** @enum {string} */
              status: 'queued' | 'running' | 'done' | 'stopped';
              total: number;
            };
          };
        };
        /** @description Default Response */
        400: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              error: {
                /** @enum {string} */
                code:
                  | 'unauthorized'
                  | 'forbidden'
                  | 'webhook_secret_missing'
                  | 'webhook_secret_invalid'
                  | 'not_found'
                  | 'invalid_request'
                  | 'payload_too_large'
                  | 'unsupported_media_type'
                  | 'invalid_trigger_type'
                  | 'missing_trigger_config'
                  | 'unknown_trigger_config'
                  | 'invalid_cron'
                  | 'dangling_entry'
                  | 'duplicate_node_id'
                  | 'invalid_node_type'
                  | 'missing_required_param'
                  | 'unknown_param'
                  | 'invalid_param_type'
                  | 'invalid_enum_value'
                  | 'invalid_output_schema'
                  | 'invalid_edge'
                  | 'dangling_reference'
                  | 'invalid_template'
                  | 'invalid_secret_ref'
                  | 'invalid_usage'
                  | 'invalid_input_schema'
                  | 'workflow_already_exists'
                  | 'workflow_changed'
                  | 'workflow_not_published'
                  | 'idempotency_key_reused'
                  | 'approval_already_decided'
                  | 'run_already_terminal'
                  | 'run_not_finished'
                  | 'bulk_action_active'
                  | 'bulk_count_changed'
                  | 'retention_unavailable'
                  | 'feature_disabled'
                  | 'rate_limited'
                  | 'queue_full'
                  | 'range_too_large'
                  | 'compile_failed'
                  | 'compile_upstream_failed'
                  | 'secrets_unavailable'
                  | 'secret_missing'
                  | 'webhook_signature_missing'
                  | 'webhook_signature_invalid'
                  | 'database_unavailable'
                  | 'database_busy'
                  | 'draining'
                  | 'internal_error';
                details?: {
                  code: string;
                  message: string;
                  path: string;
                }[];
                message: string;
              };
            };
          };
        };
        /** @description Default Response */
        401: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              error: {
                /** @enum {string} */
                code:
                  | 'unauthorized'
                  | 'forbidden'
                  | 'webhook_secret_missing'
                  | 'webhook_secret_invalid'
                  | 'not_found'
                  | 'invalid_request'
                  | 'payload_too_large'
                  | 'unsupported_media_type'
                  | 'invalid_trigger_type'
                  | 'missing_trigger_config'
                  | 'unknown_trigger_config'
                  | 'invalid_cron'
                  | 'dangling_entry'
                  | 'duplicate_node_id'
                  | 'invalid_node_type'
                  | 'missing_required_param'
                  | 'unknown_param'
                  | 'invalid_param_type'
                  | 'invalid_enum_value'
                  | 'invalid_output_schema'
                  | 'invalid_edge'
                  | 'dangling_reference'
                  | 'invalid_template'
                  | 'invalid_secret_ref'
                  | 'invalid_usage'
                  | 'invalid_input_schema'
                  | 'workflow_already_exists'
                  | 'workflow_changed'
                  | 'workflow_not_published'
                  | 'idempotency_key_reused'
                  | 'approval_already_decided'
                  | 'run_already_terminal'
                  | 'run_not_finished'
                  | 'bulk_action_active'
                  | 'bulk_count_changed'
                  | 'retention_unavailable'
                  | 'feature_disabled'
                  | 'rate_limited'
                  | 'queue_full'
                  | 'range_too_large'
                  | 'compile_failed'
                  | 'compile_upstream_failed'
                  | 'secrets_unavailable'
                  | 'secret_missing'
                  | 'webhook_signature_missing'
                  | 'webhook_signature_invalid'
                  | 'database_unavailable'
                  | 'database_busy'
                  | 'draining'
                  | 'internal_error';
                details?: {
                  code: string;
                  message: string;
                  path: string;
                }[];
                message: string;
              };
            };
          };
        };
        /** @description Default Response */
        403: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              error: {
                /** @enum {string} */
                code:
                  | 'unauthorized'
                  | 'forbidden'
                  | 'webhook_secret_missing'
                  | 'webhook_secret_invalid'
                  | 'not_found'
                  | 'invalid_request'
                  | 'payload_too_large'
                  | 'unsupported_media_type'
                  | 'invalid_trigger_type'
                  | 'missing_trigger_config'
                  | 'unknown_trigger_config'
                  | 'invalid_cron'
                  | 'dangling_entry'
                  | 'duplicate_node_id'
                  | 'invalid_node_type'
                  | 'missing_required_param'
                  | 'unknown_param'
                  | 'invalid_param_type'
                  | 'invalid_enum_value'
                  | 'invalid_output_schema'
                  | 'invalid_edge'
                  | 'dangling_reference'
                  | 'invalid_template'
                  | 'invalid_secret_ref'
                  | 'invalid_usage'
                  | 'invalid_input_schema'
                  | 'workflow_already_exists'
                  | 'workflow_changed'
                  | 'workflow_not_published'
                  | 'idempotency_key_reused'
                  | 'approval_already_decided'
                  | 'run_already_terminal'
                  | 'run_not_finished'
                  | 'bulk_action_active'
                  | 'bulk_count_changed'
                  | 'retention_unavailable'
                  | 'feature_disabled'
                  | 'rate_limited'
                  | 'queue_full'
                  | 'range_too_large'
                  | 'compile_failed'
                  | 'compile_upstream_failed'
                  | 'secrets_unavailable'
                  | 'secret_missing'
                  | 'webhook_signature_missing'
                  | 'webhook_signature_invalid'
                  | 'database_unavailable'
                  | 'database_busy'
                  | 'draining'
                  | 'internal_error';
                details?: {
                  code: string;
                  message: string;
                  path: string;
                }[];
                message: string;
              };
            };
          };
        };
        /** @description Default Response */
        404: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              error: {
                /** @enum {string} */
                code:
                  | 'unauthorized'
                  | 'forbidden'
                  | 'webhook_secret_missing'
                  | 'webhook_secret_invalid'
                  | 'not_found'
                  | 'invalid_request'
                  | 'payload_too_large'
                  | 'unsupported_media_type'
                  | 'invalid_trigger_type'
                  | 'missing_trigger_config'
                  | 'unknown_trigger_config'
                  | 'invalid_cron'
                  | 'dangling_entry'
                  | 'duplicate_node_id'
                  | 'invalid_node_type'
                  | 'missing_required_param'
                  | 'unknown_param'
                  | 'invalid_param_type'
                  | 'invalid_enum_value'
                  | 'invalid_output_schema'
                  | 'invalid_edge'
                  | 'dangling_reference'
                  | 'invalid_template'
                  | 'invalid_secret_ref'
                  | 'invalid_usage'
                  | 'invalid_input_schema'
                  | 'workflow_already_exists'
                  | 'workflow_changed'
                  | 'workflow_not_published'
                  | 'idempotency_key_reused'
                  | 'approval_already_decided'
                  | 'run_already_terminal'
                  | 'run_not_finished'
                  | 'bulk_action_active'
                  | 'bulk_count_changed'
                  | 'retention_unavailable'
                  | 'feature_disabled'
                  | 'rate_limited'
                  | 'queue_full'
                  | 'range_too_large'
                  | 'compile_failed'
                  | 'compile_upstream_failed'
                  | 'secrets_unavailable'
                  | 'secret_missing'
                  | 'webhook_signature_missing'
                  | 'webhook_signature_invalid'
                  | 'database_unavailable'
                  | 'database_busy'
                  | 'draining'
                  | 'internal_error';
                details?: {
                  code: string;
                  message: string;
                  path: string;
                }[];
                message: string;
              };
            };
          };
        };
        /** @description Default Response */
        409: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              error: {
                /** @enum {string} */
                code:
                  | 'unauthorized'
                  | 'forbidden'
                  | 'webhook_secret_missing'
                  | 'webhook_secret_invalid'
                  | 'not_found'
                  | 'invalid_request'
                  | 'payload_too_large'
                  | 'unsupported_media_type'
                  | 'invalid_trigger_type'
                  | 'missing_trigger_config'
                  | 'unknown_trigger_config'
                  | 'invalid_cron'
                  | 'dangling_entry'
                  | 'duplicate_node_id'
                  | 'invalid_node_type'
                  | 'missing_required_param'
                  | 'unknown_param'
                  | 'invalid_param_type'
                  | 'invalid_enum_value'
                  | 'invalid_output_schema'
                  | 'invalid_edge'
                  | 'dangling_reference'
                  | 'invalid_template'
                  | 'invalid_secret_ref'
                  | 'invalid_usage'
                  | 'invalid_input_schema'
                  | 'workflow_already_exists'
                  | 'workflow_changed'
                  | 'workflow_not_published'
                  | 'idempotency_key_reused'
                  | 'approval_already_decided'
                  | 'run_already_terminal'
                  | 'run_not_finished'
                  | 'bulk_action_active'
                  | 'bulk_count_changed'
                  | 'retention_unavailable'
                  | 'feature_disabled'
                  | 'rate_limited'
                  | 'queue_full'
                  | 'range_too_large'
                  | 'compile_failed'
                  | 'compile_upstream_failed'
                  | 'secrets_unavailable'
                  | 'secret_missing'
                  | 'webhook_signature_missing'
                  | 'webhook_signature_invalid'
                  | 'database_unavailable'
                  | 'database_busy'
                  | 'draining'
                  | 'internal_error';
                details?: {
                  code: string;
                  message: string;
                  path: string;
                }[];
                message: string;
              };
            };
          };
        };
        /** @description Default Response */
        413: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              error: {
                /** @enum {string} */
                code:
                  | 'unauthorized'
                  | 'forbidden'
                  | 'webhook_secret_missing'
                  | 'webhook_secret_invalid'
                  | 'not_found'
                  | 'invalid_request'
                  | 'payload_too_large'
                  | 'unsupported_media_type'
                  | 'invalid_trigger_type'
                  | 'missing_trigger_config'
                  | 'unknown_trigger_config'
                  | 'invalid_cron'
                  | 'dangling_entry'
                  | 'duplicate_node_id'
                  | 'invalid_node_type'
                  | 'missing_required_param'
                  | 'unknown_param'
                  | 'invalid_param_type'
                  | 'invalid_enum_value'
                  | 'invalid_output_schema'
                  | 'invalid_edge'
                  | 'dangling_reference'
                  | 'invalid_template'
                  | 'invalid_secret_ref'
                  | 'invalid_usage'
                  | 'invalid_input_schema'
                  | 'workflow_already_exists'
                  | 'workflow_changed'
                  | 'workflow_not_published'
                  | 'idempotency_key_reused'
                  | 'approval_already_decided'
                  | 'run_already_terminal'
                  | 'run_not_finished'
                  | 'bulk_action_active'
                  | 'bulk_count_changed'
                  | 'retention_unavailable'
                  | 'feature_disabled'
                  | 'rate_limited'
                  | 'queue_full'
                  | 'range_too_large'
                  | 'compile_failed'
                  | 'compile_upstream_failed'
                  | 'secrets_unavailable'
                  | 'secret_missing'
                  | 'webhook_signature_missing'
                  | 'webhook_signature_invalid'
                  | 'database_unavailable'
                  | 'database_busy'
                  | 'draining'
                  | 'internal_error';
                details?: {
                  code: string;
                  message: string;
                  path: string;
                }[];
                message: string;
              };
            };
          };
        };
        /** @description Default Response */
        415: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              error: {
                /** @enum {string} */
                code:
                  | 'unauthorized'
                  | 'forbidden'
                  | 'webhook_secret_missing'
                  | 'webhook_secret_invalid'
                  | 'not_found'
                  | 'invalid_request'
                  | 'payload_too_large'
                  | 'unsupported_media_type'
                  | 'invalid_trigger_type'
                  | 'missing_trigger_config'
                  | 'unknown_trigger_config'
                  | 'invalid_cron'
                  | 'dangling_entry'
                  | 'duplicate_node_id'
                  | 'invalid_node_type'
                  | 'missing_required_param'
                  | 'unknown_param'
                  | 'invalid_param_type'
                  | 'invalid_enum_value'
                  | 'invalid_output_schema'
                  | 'invalid_edge'
                  | 'dangling_reference'
                  | 'invalid_template'
                  | 'invalid_secret_ref'
                  | 'invalid_usage'
                  | 'invalid_input_schema'
                  | 'workflow_already_exists'
                  | 'workflow_changed'
                  | 'workflow_not_published'
                  | 'idempotency_key_reused'
                  | 'approval_already_decided'
                  | 'run_already_terminal'
                  | 'run_not_finished'
                  | 'bulk_action_active'
                  | 'bulk_count_changed'
                  | 'retention_unavailable'
                  | 'feature_disabled'
                  | 'rate_limited'
                  | 'queue_full'
                  | 'range_too_large'
                  | 'compile_failed'
                  | 'compile_upstream_failed'
                  | 'secrets_unavailable'
                  | 'secret_missing'
                  | 'webhook_signature_missing'
                  | 'webhook_signature_invalid'
                  | 'database_unavailable'
                  | 'database_busy'
                  | 'draining'
                  | 'internal_error';
                details?: {
                  code: string;
                  message: string;
                  path: string;
                }[];
                message: string;
              };
            };
          };
        };
        /** @description Default Response */
        422: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              error: {
                /** @enum {string} */
                code:
                  | 'unauthorized'
                  | 'forbidden'
                  | 'webhook_secret_missing'
                  | 'webhook_secret_invalid'
                  | 'not_found'
                  | 'invalid_request'
                  | 'payload_too_large'
                  | 'unsupported_media_type'
                  | 'invalid_trigger_type'
                  | 'missing_trigger_config'
                  | 'unknown_trigger_config'
                  | 'invalid_cron'
                  | 'dangling_entry'
                  | 'duplicate_node_id'
                  | 'invalid_node_type'
                  | 'missing_required_param'
                  | 'unknown_param'
                  | 'invalid_param_type'
                  | 'invalid_enum_value'
                  | 'invalid_output_schema'
                  | 'invalid_edge'
                  | 'dangling_reference'
                  | 'invalid_template'
                  | 'invalid_secret_ref'
                  | 'invalid_usage'
                  | 'invalid_input_schema'
                  | 'workflow_already_exists'
                  | 'workflow_changed'
                  | 'workflow_not_published'
                  | 'idempotency_key_reused'
                  | 'approval_already_decided'
                  | 'run_already_terminal'
                  | 'run_not_finished'
                  | 'bulk_action_active'
                  | 'bulk_count_changed'
                  | 'retention_unavailable'
                  | 'feature_disabled'
                  | 'rate_limited'
                  | 'queue_full'
                  | 'range_too_large'
                  | 'compile_failed'
                  | 'compile_upstream_failed'
                  | 'secrets_unavailable'
                  | 'secret_missing'
                  | 'webhook_signature_missing'
                  | 'webhook_signature_invalid'
                  | 'database_unavailable'
                  | 'database_busy'
                  | 'draining'
                  | 'internal_error';
                details?: {
                  code: string;
                  message: string;
                  path: string;
                }[];
                message: string;
              };
            };
          };
        };
        /** @description Default Response */
        429: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              error: {
                /** @enum {string} */
                code:
                  | 'unauthorized'
                  | 'forbidden'
                  | 'webhook_secret_missing'
                  | 'webhook_secret_invalid'
                  | 'not_found'
                  | 'invalid_request'
                  | 'payload_too_large'
                  | 'unsupported_media_type'
                  | 'invalid_trigger_type'
                  | 'missing_trigger_config'
                  | 'unknown_trigger_config'
                  | 'invalid_cron'
                  | 'dangling_entry'
                  | 'duplicate_node_id'
                  | 'invalid_node_type'
                  | 'missing_required_param'
                  | 'unknown_param'
                  | 'invalid_param_type'
                  | 'invalid_enum_value'
                  | 'invalid_output_schema'
                  | 'invalid_edge'
                  | 'dangling_reference'
                  | 'invalid_template'
                  | 'invalid_secret_ref'
                  | 'invalid_usage'
                  | 'invalid_input_schema'
                  | 'workflow_already_exists'
                  | 'workflow_changed'
                  | 'workflow_not_published'
                  | 'idempotency_key_reused'
                  | 'approval_already_decided'
                  | 'run_already_terminal'
                  | 'run_not_finished'
                  | 'bulk_action_active'
                  | 'bulk_count_changed'
                  | 'retention_unavailable'
                  | 'feature_disabled'
                  | 'rate_limited'
                  | 'queue_full'
                  | 'range_too_large'
                  | 'compile_failed'
                  | 'compile_upstream_failed'
                  | 'secrets_unavailable'
                  | 'secret_missing'
                  | 'webhook_signature_missing'
                  | 'webhook_signature_invalid'
                  | 'database_unavailable'
                  | 'database_busy'
                  | 'draining'
                  | 'internal_error';
                details?: {
                  code: string;
                  message: string;
                  path: string;
                }[];
                message: string;
              };
            };
          };
        };
        /** @description Default Response */
        500: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              error: {
                /** @enum {string} */
                code:
                  | 'unauthorized'
                  | 'forbidden'
                  | 'webhook_secret_missing'
                  | 'webhook_secret_invalid'
                  | 'not_found'
                  | 'invalid_request'
                  | 'payload_too_large'
                  | 'unsupported_media_type'
                  | 'invalid_trigger_type'
                  | 'missing_trigger_config'
                  | 'unknown_trigger_config'
                  | 'invalid_cron'
                  | 'dangling_entry'
                  | 'duplicate_node_id'
                  | 'invalid_node_type'
                  | 'missing_required_param'
                  | 'unknown_param'
                  | 'invalid_param_type'
                  | 'invalid_enum_value'
                  | 'invalid_output_schema'
                  | 'invalid_edge'
                  | 'dangling_reference'
                  | 'invalid_template'
                  | 'invalid_secret_ref'
                  | 'invalid_usage'
                  | 'invalid_input_schema'
                  | 'workflow_already_exists'
                  | 'workflow_changed'
                  | 'workflow_not_published'
                  | 'idempotency_key_reused'
                  | 'approval_already_decided'
                  | 'run_already_terminal'
                  | 'run_not_finished'
                  | 'bulk_action_active'
                  | 'bulk_count_changed'
                  | 'retention_unavailable'
                  | 'feature_disabled'
                  | 'rate_limited'
                  | 'queue_full'
                  | 'range_too_large'
                  | 'compile_failed'
                  | 'compile_upstream_failed'
                  | 'secrets_unavailable'
                  | 'secret_missing'
                  | 'webhook_signature_missing'
                  | 'webhook_signature_invalid'
                  | 'database_unavailable'
                  | 'database_busy'
                  | 'draining'
                  | 'internal_error';
                details?: {
                  code: string;
                  message: string;
                  path: string;
                }[];
                message: string;
              };
            };
          };
        };
        /** @description Default Response */
        503: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              error: {
                /** @enum {string} */
                code:
                  | 'unauthorized'
                  | 'forbidden'
                  | 'webhook_secret_missing'
                  | 'webhook_secret_invalid'
                  | 'not_found'
                  | 'invalid_request'
                  | 'payload_too_large'
                  | 'unsupported_media_type'
                  | 'invalid_trigger_type'
                  | 'missing_trigger_config'
                  | 'unknown_trigger_config'
                  | 'invalid_cron'
                  | 'dangling_entry'
                  | 'duplicate_node_id'
                  | 'invalid_node_type'
                  | 'missing_required_param'
                  | 'unknown_param'
                  | 'invalid_param_type'
                  | 'invalid_enum_value'
                  | 'invalid_output_schema'
                  | 'invalid_edge'
                  | 'dangling_reference'
                  | 'invalid_template'
                  | 'invalid_secret_ref'
                  | 'invalid_usage'
                  | 'invalid_input_schema'
                  | 'workflow_already_exists'
                  | 'workflow_changed'
                  | 'workflow_not_published'
                  | 'idempotency_key_reused'
                  | 'approval_already_decided'
                  | 'run_already_terminal'
                  | 'run_not_finished'
                  | 'bulk_action_active'
                  | 'bulk_count_changed'
                  | 'retention_unavailable'
                  | 'feature_disabled'
                  | 'rate_limited'
                  | 'queue_full'
                  | 'range_too_large'
                  | 'compile_failed'
                  | 'compile_upstream_failed'
                  | 'secrets_unavailable'
                  | 'secret_missing'
                  | 'webhook_signature_missing'
                  | 'webhook_signature_invalid'
                  | 'database_unavailable'
                  | 'database_busy'
                  | 'draining'
                  | 'internal_error';
                details?: {
                  code: string;
                  message: string;
                  path: string;
                }[];
                message: string;
              };
            };
          };
        };
      };
    };
    delete?: never;
    options?: never;
    head?: never;
    patch?: never;
    trace?: never;
  };
  '/catalog': {
    parameters: {
      query?: never;
      header?: never;
      path?: never;
      cookie?: never;
    };
    /** @description The node and trigger catalogs publish validates against: `pack` is the pack catalog file as read, `extension` the extension catalog when RELAY_EXT_CATALOG is on, otherwise null. */
    get: {
      parameters: {
        query?: never;
        header?: never;
        path?: never;
        cookie?: never;
      };
      requestBody?: never;
      responses: {
        /** @description Default Response */
        200: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              extension: {
                [key: string]: unknown;
              } | null;
              pack: {
                [key: string]: unknown;
              };
            };
          };
        };
        /** @description Default Response */
        401: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              error: {
                /** @enum {string} */
                code:
                  | 'unauthorized'
                  | 'forbidden'
                  | 'webhook_secret_missing'
                  | 'webhook_secret_invalid'
                  | 'not_found'
                  | 'invalid_request'
                  | 'payload_too_large'
                  | 'unsupported_media_type'
                  | 'invalid_trigger_type'
                  | 'missing_trigger_config'
                  | 'unknown_trigger_config'
                  | 'invalid_cron'
                  | 'dangling_entry'
                  | 'duplicate_node_id'
                  | 'invalid_node_type'
                  | 'missing_required_param'
                  | 'unknown_param'
                  | 'invalid_param_type'
                  | 'invalid_enum_value'
                  | 'invalid_output_schema'
                  | 'invalid_edge'
                  | 'dangling_reference'
                  | 'invalid_template'
                  | 'invalid_secret_ref'
                  | 'invalid_usage'
                  | 'invalid_input_schema'
                  | 'workflow_already_exists'
                  | 'workflow_changed'
                  | 'workflow_not_published'
                  | 'idempotency_key_reused'
                  | 'approval_already_decided'
                  | 'run_already_terminal'
                  | 'run_not_finished'
                  | 'bulk_action_active'
                  | 'bulk_count_changed'
                  | 'retention_unavailable'
                  | 'feature_disabled'
                  | 'rate_limited'
                  | 'queue_full'
                  | 'range_too_large'
                  | 'compile_failed'
                  | 'compile_upstream_failed'
                  | 'secrets_unavailable'
                  | 'secret_missing'
                  | 'webhook_signature_missing'
                  | 'webhook_signature_invalid'
                  | 'database_unavailable'
                  | 'database_busy'
                  | 'draining'
                  | 'internal_error';
                details?: {
                  code: string;
                  message: string;
                  path: string;
                }[];
                message: string;
              };
            };
          };
        };
        /** @description Default Response */
        403: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              error: {
                /** @enum {string} */
                code:
                  | 'unauthorized'
                  | 'forbidden'
                  | 'webhook_secret_missing'
                  | 'webhook_secret_invalid'
                  | 'not_found'
                  | 'invalid_request'
                  | 'payload_too_large'
                  | 'unsupported_media_type'
                  | 'invalid_trigger_type'
                  | 'missing_trigger_config'
                  | 'unknown_trigger_config'
                  | 'invalid_cron'
                  | 'dangling_entry'
                  | 'duplicate_node_id'
                  | 'invalid_node_type'
                  | 'missing_required_param'
                  | 'unknown_param'
                  | 'invalid_param_type'
                  | 'invalid_enum_value'
                  | 'invalid_output_schema'
                  | 'invalid_edge'
                  | 'dangling_reference'
                  | 'invalid_template'
                  | 'invalid_secret_ref'
                  | 'invalid_usage'
                  | 'invalid_input_schema'
                  | 'workflow_already_exists'
                  | 'workflow_changed'
                  | 'workflow_not_published'
                  | 'idempotency_key_reused'
                  | 'approval_already_decided'
                  | 'run_already_terminal'
                  | 'run_not_finished'
                  | 'bulk_action_active'
                  | 'bulk_count_changed'
                  | 'retention_unavailable'
                  | 'feature_disabled'
                  | 'rate_limited'
                  | 'queue_full'
                  | 'range_too_large'
                  | 'compile_failed'
                  | 'compile_upstream_failed'
                  | 'secrets_unavailable'
                  | 'secret_missing'
                  | 'webhook_signature_missing'
                  | 'webhook_signature_invalid'
                  | 'database_unavailable'
                  | 'database_busy'
                  | 'draining'
                  | 'internal_error';
                details?: {
                  code: string;
                  message: string;
                  path: string;
                }[];
                message: string;
              };
            };
          };
        };
        /** @description Default Response */
        500: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              error: {
                /** @enum {string} */
                code:
                  | 'unauthorized'
                  | 'forbidden'
                  | 'webhook_secret_missing'
                  | 'webhook_secret_invalid'
                  | 'not_found'
                  | 'invalid_request'
                  | 'payload_too_large'
                  | 'unsupported_media_type'
                  | 'invalid_trigger_type'
                  | 'missing_trigger_config'
                  | 'unknown_trigger_config'
                  | 'invalid_cron'
                  | 'dangling_entry'
                  | 'duplicate_node_id'
                  | 'invalid_node_type'
                  | 'missing_required_param'
                  | 'unknown_param'
                  | 'invalid_param_type'
                  | 'invalid_enum_value'
                  | 'invalid_output_schema'
                  | 'invalid_edge'
                  | 'dangling_reference'
                  | 'invalid_template'
                  | 'invalid_secret_ref'
                  | 'invalid_usage'
                  | 'invalid_input_schema'
                  | 'workflow_already_exists'
                  | 'workflow_changed'
                  | 'workflow_not_published'
                  | 'idempotency_key_reused'
                  | 'approval_already_decided'
                  | 'run_already_terminal'
                  | 'run_not_finished'
                  | 'bulk_action_active'
                  | 'bulk_count_changed'
                  | 'retention_unavailable'
                  | 'feature_disabled'
                  | 'rate_limited'
                  | 'queue_full'
                  | 'range_too_large'
                  | 'compile_failed'
                  | 'compile_upstream_failed'
                  | 'secrets_unavailable'
                  | 'secret_missing'
                  | 'webhook_signature_missing'
                  | 'webhook_signature_invalid'
                  | 'database_unavailable'
                  | 'database_busy'
                  | 'draining'
                  | 'internal_error';
                details?: {
                  code: string;
                  message: string;
                  path: string;
                }[];
                message: string;
              };
            };
          };
        };
        /** @description Default Response */
        503: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              error: {
                /** @enum {string} */
                code:
                  | 'unauthorized'
                  | 'forbidden'
                  | 'webhook_secret_missing'
                  | 'webhook_secret_invalid'
                  | 'not_found'
                  | 'invalid_request'
                  | 'payload_too_large'
                  | 'unsupported_media_type'
                  | 'invalid_trigger_type'
                  | 'missing_trigger_config'
                  | 'unknown_trigger_config'
                  | 'invalid_cron'
                  | 'dangling_entry'
                  | 'duplicate_node_id'
                  | 'invalid_node_type'
                  | 'missing_required_param'
                  | 'unknown_param'
                  | 'invalid_param_type'
                  | 'invalid_enum_value'
                  | 'invalid_output_schema'
                  | 'invalid_edge'
                  | 'dangling_reference'
                  | 'invalid_template'
                  | 'invalid_secret_ref'
                  | 'invalid_usage'
                  | 'invalid_input_schema'
                  | 'workflow_already_exists'
                  | 'workflow_changed'
                  | 'workflow_not_published'
                  | 'idempotency_key_reused'
                  | 'approval_already_decided'
                  | 'run_already_terminal'
                  | 'run_not_finished'
                  | 'bulk_action_active'
                  | 'bulk_count_changed'
                  | 'retention_unavailable'
                  | 'feature_disabled'
                  | 'rate_limited'
                  | 'queue_full'
                  | 'range_too_large'
                  | 'compile_failed'
                  | 'compile_upstream_failed'
                  | 'secrets_unavailable'
                  | 'secret_missing'
                  | 'webhook_signature_missing'
                  | 'webhook_signature_invalid'
                  | 'database_unavailable'
                  | 'database_busy'
                  | 'draining'
                  | 'internal_error';
                details?: {
                  code: string;
                  message: string;
                  path: string;
                }[];
                message: string;
              };
            };
          };
        };
      };
    };
    put?: never;
    post?: never;
    delete?: never;
    options?: never;
    head?: never;
    patch?: never;
    trace?: never;
  };
  '/data/erasure': {
    parameters: {
      query?: never;
      header?: never;
      path?: never;
      cookie?: never;
    };
    get?: never;
    put?: never;
    /** @description Deletes the finished runs whose stored data mentions `subject` (case-insensitive substring of run input and error, step input, output, error and attempts, approval message and comment), one batch per call. Repeat while `more` is true or `held` or `live` is above zero. The subject is not stored. Cannot be undone. */
    post: {
      parameters: {
        query?: never;
        header?: never;
        path?: never;
        cookie?: never;
      };
      requestBody: {
        content: {
          'application/json': {
            /**
             * @description Must be true: the matching runs are gone for good
             * @enum {boolean}
             */
            confirm: true;
            /** @description Text that identifies the person, such as an email address; at least 3 characters */
            subject: string;
          };
        };
      };
      responses: {
        /** @description Default Response */
        200: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              /** @description Finished runs deleted by this call */
              erased: number;
              /** @description Finished matching runs another transaction held; call again to erase them */
              held: number;
              /** @description Matching runs not finished yet, so not erased; call again once they end */
              live: number;
              /** @description The batch was full, so more matching runs may remain */
              more: boolean;
            };
          };
        };
        /** @description Default Response */
        400: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              error: {
                /** @enum {string} */
                code:
                  | 'unauthorized'
                  | 'forbidden'
                  | 'webhook_secret_missing'
                  | 'webhook_secret_invalid'
                  | 'not_found'
                  | 'invalid_request'
                  | 'payload_too_large'
                  | 'unsupported_media_type'
                  | 'invalid_trigger_type'
                  | 'missing_trigger_config'
                  | 'unknown_trigger_config'
                  | 'invalid_cron'
                  | 'dangling_entry'
                  | 'duplicate_node_id'
                  | 'invalid_node_type'
                  | 'missing_required_param'
                  | 'unknown_param'
                  | 'invalid_param_type'
                  | 'invalid_enum_value'
                  | 'invalid_output_schema'
                  | 'invalid_edge'
                  | 'dangling_reference'
                  | 'invalid_template'
                  | 'invalid_secret_ref'
                  | 'invalid_usage'
                  | 'invalid_input_schema'
                  | 'workflow_already_exists'
                  | 'workflow_changed'
                  | 'workflow_not_published'
                  | 'idempotency_key_reused'
                  | 'approval_already_decided'
                  | 'run_already_terminal'
                  | 'run_not_finished'
                  | 'bulk_action_active'
                  | 'bulk_count_changed'
                  | 'retention_unavailable'
                  | 'feature_disabled'
                  | 'rate_limited'
                  | 'queue_full'
                  | 'range_too_large'
                  | 'compile_failed'
                  | 'compile_upstream_failed'
                  | 'secrets_unavailable'
                  | 'secret_missing'
                  | 'webhook_signature_missing'
                  | 'webhook_signature_invalid'
                  | 'database_unavailable'
                  | 'database_busy'
                  | 'draining'
                  | 'internal_error';
                details?: {
                  code: string;
                  message: string;
                  path: string;
                }[];
                message: string;
              };
            };
          };
        };
        /** @description Default Response */
        401: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              error: {
                /** @enum {string} */
                code:
                  | 'unauthorized'
                  | 'forbidden'
                  | 'webhook_secret_missing'
                  | 'webhook_secret_invalid'
                  | 'not_found'
                  | 'invalid_request'
                  | 'payload_too_large'
                  | 'unsupported_media_type'
                  | 'invalid_trigger_type'
                  | 'missing_trigger_config'
                  | 'unknown_trigger_config'
                  | 'invalid_cron'
                  | 'dangling_entry'
                  | 'duplicate_node_id'
                  | 'invalid_node_type'
                  | 'missing_required_param'
                  | 'unknown_param'
                  | 'invalid_param_type'
                  | 'invalid_enum_value'
                  | 'invalid_output_schema'
                  | 'invalid_edge'
                  | 'dangling_reference'
                  | 'invalid_template'
                  | 'invalid_secret_ref'
                  | 'invalid_usage'
                  | 'invalid_input_schema'
                  | 'workflow_already_exists'
                  | 'workflow_changed'
                  | 'workflow_not_published'
                  | 'idempotency_key_reused'
                  | 'approval_already_decided'
                  | 'run_already_terminal'
                  | 'run_not_finished'
                  | 'bulk_action_active'
                  | 'bulk_count_changed'
                  | 'retention_unavailable'
                  | 'feature_disabled'
                  | 'rate_limited'
                  | 'queue_full'
                  | 'range_too_large'
                  | 'compile_failed'
                  | 'compile_upstream_failed'
                  | 'secrets_unavailable'
                  | 'secret_missing'
                  | 'webhook_signature_missing'
                  | 'webhook_signature_invalid'
                  | 'database_unavailable'
                  | 'database_busy'
                  | 'draining'
                  | 'internal_error';
                details?: {
                  code: string;
                  message: string;
                  path: string;
                }[];
                message: string;
              };
            };
          };
        };
        /** @description Default Response */
        403: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              error: {
                /** @enum {string} */
                code:
                  | 'unauthorized'
                  | 'forbidden'
                  | 'webhook_secret_missing'
                  | 'webhook_secret_invalid'
                  | 'not_found'
                  | 'invalid_request'
                  | 'payload_too_large'
                  | 'unsupported_media_type'
                  | 'invalid_trigger_type'
                  | 'missing_trigger_config'
                  | 'unknown_trigger_config'
                  | 'invalid_cron'
                  | 'dangling_entry'
                  | 'duplicate_node_id'
                  | 'invalid_node_type'
                  | 'missing_required_param'
                  | 'unknown_param'
                  | 'invalid_param_type'
                  | 'invalid_enum_value'
                  | 'invalid_output_schema'
                  | 'invalid_edge'
                  | 'dangling_reference'
                  | 'invalid_template'
                  | 'invalid_secret_ref'
                  | 'invalid_usage'
                  | 'invalid_input_schema'
                  | 'workflow_already_exists'
                  | 'workflow_changed'
                  | 'workflow_not_published'
                  | 'idempotency_key_reused'
                  | 'approval_already_decided'
                  | 'run_already_terminal'
                  | 'run_not_finished'
                  | 'bulk_action_active'
                  | 'bulk_count_changed'
                  | 'retention_unavailable'
                  | 'feature_disabled'
                  | 'rate_limited'
                  | 'queue_full'
                  | 'range_too_large'
                  | 'compile_failed'
                  | 'compile_upstream_failed'
                  | 'secrets_unavailable'
                  | 'secret_missing'
                  | 'webhook_signature_missing'
                  | 'webhook_signature_invalid'
                  | 'database_unavailable'
                  | 'database_busy'
                  | 'draining'
                  | 'internal_error';
                details?: {
                  code: string;
                  message: string;
                  path: string;
                }[];
                message: string;
              };
            };
          };
        };
        /** @description Default Response */
        404: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              error: {
                /** @enum {string} */
                code:
                  | 'unauthorized'
                  | 'forbidden'
                  | 'webhook_secret_missing'
                  | 'webhook_secret_invalid'
                  | 'not_found'
                  | 'invalid_request'
                  | 'payload_too_large'
                  | 'unsupported_media_type'
                  | 'invalid_trigger_type'
                  | 'missing_trigger_config'
                  | 'unknown_trigger_config'
                  | 'invalid_cron'
                  | 'dangling_entry'
                  | 'duplicate_node_id'
                  | 'invalid_node_type'
                  | 'missing_required_param'
                  | 'unknown_param'
                  | 'invalid_param_type'
                  | 'invalid_enum_value'
                  | 'invalid_output_schema'
                  | 'invalid_edge'
                  | 'dangling_reference'
                  | 'invalid_template'
                  | 'invalid_secret_ref'
                  | 'invalid_usage'
                  | 'invalid_input_schema'
                  | 'workflow_already_exists'
                  | 'workflow_changed'
                  | 'workflow_not_published'
                  | 'idempotency_key_reused'
                  | 'approval_already_decided'
                  | 'run_already_terminal'
                  | 'run_not_finished'
                  | 'bulk_action_active'
                  | 'bulk_count_changed'
                  | 'retention_unavailable'
                  | 'feature_disabled'
                  | 'rate_limited'
                  | 'queue_full'
                  | 'range_too_large'
                  | 'compile_failed'
                  | 'compile_upstream_failed'
                  | 'secrets_unavailable'
                  | 'secret_missing'
                  | 'webhook_signature_missing'
                  | 'webhook_signature_invalid'
                  | 'database_unavailable'
                  | 'database_busy'
                  | 'draining'
                  | 'internal_error';
                details?: {
                  code: string;
                  message: string;
                  path: string;
                }[];
                message: string;
              };
            };
          };
        };
        /** @description Default Response */
        409: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              error: {
                /** @enum {string} */
                code:
                  | 'unauthorized'
                  | 'forbidden'
                  | 'webhook_secret_missing'
                  | 'webhook_secret_invalid'
                  | 'not_found'
                  | 'invalid_request'
                  | 'payload_too_large'
                  | 'unsupported_media_type'
                  | 'invalid_trigger_type'
                  | 'missing_trigger_config'
                  | 'unknown_trigger_config'
                  | 'invalid_cron'
                  | 'dangling_entry'
                  | 'duplicate_node_id'
                  | 'invalid_node_type'
                  | 'missing_required_param'
                  | 'unknown_param'
                  | 'invalid_param_type'
                  | 'invalid_enum_value'
                  | 'invalid_output_schema'
                  | 'invalid_edge'
                  | 'dangling_reference'
                  | 'invalid_template'
                  | 'invalid_secret_ref'
                  | 'invalid_usage'
                  | 'invalid_input_schema'
                  | 'workflow_already_exists'
                  | 'workflow_changed'
                  | 'workflow_not_published'
                  | 'idempotency_key_reused'
                  | 'approval_already_decided'
                  | 'run_already_terminal'
                  | 'run_not_finished'
                  | 'bulk_action_active'
                  | 'bulk_count_changed'
                  | 'retention_unavailable'
                  | 'feature_disabled'
                  | 'rate_limited'
                  | 'queue_full'
                  | 'range_too_large'
                  | 'compile_failed'
                  | 'compile_upstream_failed'
                  | 'secrets_unavailable'
                  | 'secret_missing'
                  | 'webhook_signature_missing'
                  | 'webhook_signature_invalid'
                  | 'database_unavailable'
                  | 'database_busy'
                  | 'draining'
                  | 'internal_error';
                details?: {
                  code: string;
                  message: string;
                  path: string;
                }[];
                message: string;
              };
            };
          };
        };
        /** @description Default Response */
        413: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              error: {
                /** @enum {string} */
                code:
                  | 'unauthorized'
                  | 'forbidden'
                  | 'webhook_secret_missing'
                  | 'webhook_secret_invalid'
                  | 'not_found'
                  | 'invalid_request'
                  | 'payload_too_large'
                  | 'unsupported_media_type'
                  | 'invalid_trigger_type'
                  | 'missing_trigger_config'
                  | 'unknown_trigger_config'
                  | 'invalid_cron'
                  | 'dangling_entry'
                  | 'duplicate_node_id'
                  | 'invalid_node_type'
                  | 'missing_required_param'
                  | 'unknown_param'
                  | 'invalid_param_type'
                  | 'invalid_enum_value'
                  | 'invalid_output_schema'
                  | 'invalid_edge'
                  | 'dangling_reference'
                  | 'invalid_template'
                  | 'invalid_secret_ref'
                  | 'invalid_usage'
                  | 'invalid_input_schema'
                  | 'workflow_already_exists'
                  | 'workflow_changed'
                  | 'workflow_not_published'
                  | 'idempotency_key_reused'
                  | 'approval_already_decided'
                  | 'run_already_terminal'
                  | 'run_not_finished'
                  | 'bulk_action_active'
                  | 'bulk_count_changed'
                  | 'retention_unavailable'
                  | 'feature_disabled'
                  | 'rate_limited'
                  | 'queue_full'
                  | 'range_too_large'
                  | 'compile_failed'
                  | 'compile_upstream_failed'
                  | 'secrets_unavailable'
                  | 'secret_missing'
                  | 'webhook_signature_missing'
                  | 'webhook_signature_invalid'
                  | 'database_unavailable'
                  | 'database_busy'
                  | 'draining'
                  | 'internal_error';
                details?: {
                  code: string;
                  message: string;
                  path: string;
                }[];
                message: string;
              };
            };
          };
        };
        /** @description Default Response */
        415: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              error: {
                /** @enum {string} */
                code:
                  | 'unauthorized'
                  | 'forbidden'
                  | 'webhook_secret_missing'
                  | 'webhook_secret_invalid'
                  | 'not_found'
                  | 'invalid_request'
                  | 'payload_too_large'
                  | 'unsupported_media_type'
                  | 'invalid_trigger_type'
                  | 'missing_trigger_config'
                  | 'unknown_trigger_config'
                  | 'invalid_cron'
                  | 'dangling_entry'
                  | 'duplicate_node_id'
                  | 'invalid_node_type'
                  | 'missing_required_param'
                  | 'unknown_param'
                  | 'invalid_param_type'
                  | 'invalid_enum_value'
                  | 'invalid_output_schema'
                  | 'invalid_edge'
                  | 'dangling_reference'
                  | 'invalid_template'
                  | 'invalid_secret_ref'
                  | 'invalid_usage'
                  | 'invalid_input_schema'
                  | 'workflow_already_exists'
                  | 'workflow_changed'
                  | 'workflow_not_published'
                  | 'idempotency_key_reused'
                  | 'approval_already_decided'
                  | 'run_already_terminal'
                  | 'run_not_finished'
                  | 'bulk_action_active'
                  | 'bulk_count_changed'
                  | 'retention_unavailable'
                  | 'feature_disabled'
                  | 'rate_limited'
                  | 'queue_full'
                  | 'range_too_large'
                  | 'compile_failed'
                  | 'compile_upstream_failed'
                  | 'secrets_unavailable'
                  | 'secret_missing'
                  | 'webhook_signature_missing'
                  | 'webhook_signature_invalid'
                  | 'database_unavailable'
                  | 'database_busy'
                  | 'draining'
                  | 'internal_error';
                details?: {
                  code: string;
                  message: string;
                  path: string;
                }[];
                message: string;
              };
            };
          };
        };
        /** @description Default Response */
        429: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              error: {
                /** @enum {string} */
                code:
                  | 'unauthorized'
                  | 'forbidden'
                  | 'webhook_secret_missing'
                  | 'webhook_secret_invalid'
                  | 'not_found'
                  | 'invalid_request'
                  | 'payload_too_large'
                  | 'unsupported_media_type'
                  | 'invalid_trigger_type'
                  | 'missing_trigger_config'
                  | 'unknown_trigger_config'
                  | 'invalid_cron'
                  | 'dangling_entry'
                  | 'duplicate_node_id'
                  | 'invalid_node_type'
                  | 'missing_required_param'
                  | 'unknown_param'
                  | 'invalid_param_type'
                  | 'invalid_enum_value'
                  | 'invalid_output_schema'
                  | 'invalid_edge'
                  | 'dangling_reference'
                  | 'invalid_template'
                  | 'invalid_secret_ref'
                  | 'invalid_usage'
                  | 'invalid_input_schema'
                  | 'workflow_already_exists'
                  | 'workflow_changed'
                  | 'workflow_not_published'
                  | 'idempotency_key_reused'
                  | 'approval_already_decided'
                  | 'run_already_terminal'
                  | 'run_not_finished'
                  | 'bulk_action_active'
                  | 'bulk_count_changed'
                  | 'retention_unavailable'
                  | 'feature_disabled'
                  | 'rate_limited'
                  | 'queue_full'
                  | 'range_too_large'
                  | 'compile_failed'
                  | 'compile_upstream_failed'
                  | 'secrets_unavailable'
                  | 'secret_missing'
                  | 'webhook_signature_missing'
                  | 'webhook_signature_invalid'
                  | 'database_unavailable'
                  | 'database_busy'
                  | 'draining'
                  | 'internal_error';
                details?: {
                  code: string;
                  message: string;
                  path: string;
                }[];
                message: string;
              };
            };
          };
        };
        /** @description Default Response */
        500: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              error: {
                /** @enum {string} */
                code:
                  | 'unauthorized'
                  | 'forbidden'
                  | 'webhook_secret_missing'
                  | 'webhook_secret_invalid'
                  | 'not_found'
                  | 'invalid_request'
                  | 'payload_too_large'
                  | 'unsupported_media_type'
                  | 'invalid_trigger_type'
                  | 'missing_trigger_config'
                  | 'unknown_trigger_config'
                  | 'invalid_cron'
                  | 'dangling_entry'
                  | 'duplicate_node_id'
                  | 'invalid_node_type'
                  | 'missing_required_param'
                  | 'unknown_param'
                  | 'invalid_param_type'
                  | 'invalid_enum_value'
                  | 'invalid_output_schema'
                  | 'invalid_edge'
                  | 'dangling_reference'
                  | 'invalid_template'
                  | 'invalid_secret_ref'
                  | 'invalid_usage'
                  | 'invalid_input_schema'
                  | 'workflow_already_exists'
                  | 'workflow_changed'
                  | 'workflow_not_published'
                  | 'idempotency_key_reused'
                  | 'approval_already_decided'
                  | 'run_already_terminal'
                  | 'run_not_finished'
                  | 'bulk_action_active'
                  | 'bulk_count_changed'
                  | 'retention_unavailable'
                  | 'feature_disabled'
                  | 'rate_limited'
                  | 'queue_full'
                  | 'range_too_large'
                  | 'compile_failed'
                  | 'compile_upstream_failed'
                  | 'secrets_unavailable'
                  | 'secret_missing'
                  | 'webhook_signature_missing'
                  | 'webhook_signature_invalid'
                  | 'database_unavailable'
                  | 'database_busy'
                  | 'draining'
                  | 'internal_error';
                details?: {
                  code: string;
                  message: string;
                  path: string;
                }[];
                message: string;
              };
            };
          };
        };
        /** @description Default Response */
        503: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              error: {
                /** @enum {string} */
                code:
                  | 'unauthorized'
                  | 'forbidden'
                  | 'webhook_secret_missing'
                  | 'webhook_secret_invalid'
                  | 'not_found'
                  | 'invalid_request'
                  | 'payload_too_large'
                  | 'unsupported_media_type'
                  | 'invalid_trigger_type'
                  | 'missing_trigger_config'
                  | 'unknown_trigger_config'
                  | 'invalid_cron'
                  | 'dangling_entry'
                  | 'duplicate_node_id'
                  | 'invalid_node_type'
                  | 'missing_required_param'
                  | 'unknown_param'
                  | 'invalid_param_type'
                  | 'invalid_enum_value'
                  | 'invalid_output_schema'
                  | 'invalid_edge'
                  | 'dangling_reference'
                  | 'invalid_template'
                  | 'invalid_secret_ref'
                  | 'invalid_usage'
                  | 'invalid_input_schema'
                  | 'workflow_already_exists'
                  | 'workflow_changed'
                  | 'workflow_not_published'
                  | 'idempotency_key_reused'
                  | 'approval_already_decided'
                  | 'run_already_terminal'
                  | 'run_not_finished'
                  | 'bulk_action_active'
                  | 'bulk_count_changed'
                  | 'retention_unavailable'
                  | 'feature_disabled'
                  | 'rate_limited'
                  | 'queue_full'
                  | 'range_too_large'
                  | 'compile_failed'
                  | 'compile_upstream_failed'
                  | 'secrets_unavailable'
                  | 'secret_missing'
                  | 'webhook_signature_missing'
                  | 'webhook_signature_invalid'
                  | 'database_unavailable'
                  | 'database_busy'
                  | 'draining'
                  | 'internal_error';
                details?: {
                  code: string;
                  message: string;
                  path: string;
                }[];
                message: string;
              };
            };
          };
        };
      };
    };
    delete?: never;
    options?: never;
    head?: never;
    patch?: never;
    trace?: never;
  };
  '/events': {
    parameters: {
      query?: never;
      header?: never;
      path?: never;
      cookie?: never;
    };
    /** @description Run status changes as text/event-stream. Each `event: run` carries an id; send it back as Last-Event-ID (or last_event_id) to resume with nothing missed or repeated. `event: reset` means the gap was too long, or the id is no longer known: refetch state. `event: revoked` means the credential no longer allows this; the stream then ends. Comments keep the connection alive every 15 s. */
    get: {
      parameters: {
        query?: {
          /** @description Resume after this event id; the Last-Event-ID header wins when both are sent */
          last_event_id?: string;
          /** @description Only this run */
          run_id?: string;
          /** @description Only runs of this workflow */
          workflow_id?: string;
        };
        header?: never;
        path?: never;
        cookie?: never;
      };
      requestBody?: never;
      responses: {
        /** @description Server-sent events. `event: run` frames carry `id` and a JSON `data` shaped like RunEventMessage. */
        200: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'text/event-stream': string;
          };
        };
        /** @description Default Response */
        400: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              error: {
                /** @enum {string} */
                code:
                  | 'unauthorized'
                  | 'forbidden'
                  | 'webhook_secret_missing'
                  | 'webhook_secret_invalid'
                  | 'not_found'
                  | 'invalid_request'
                  | 'payload_too_large'
                  | 'unsupported_media_type'
                  | 'invalid_trigger_type'
                  | 'missing_trigger_config'
                  | 'unknown_trigger_config'
                  | 'invalid_cron'
                  | 'dangling_entry'
                  | 'duplicate_node_id'
                  | 'invalid_node_type'
                  | 'missing_required_param'
                  | 'unknown_param'
                  | 'invalid_param_type'
                  | 'invalid_enum_value'
                  | 'invalid_output_schema'
                  | 'invalid_edge'
                  | 'dangling_reference'
                  | 'invalid_template'
                  | 'invalid_secret_ref'
                  | 'invalid_usage'
                  | 'invalid_input_schema'
                  | 'workflow_already_exists'
                  | 'workflow_changed'
                  | 'workflow_not_published'
                  | 'idempotency_key_reused'
                  | 'approval_already_decided'
                  | 'run_already_terminal'
                  | 'run_not_finished'
                  | 'bulk_action_active'
                  | 'bulk_count_changed'
                  | 'retention_unavailable'
                  | 'feature_disabled'
                  | 'rate_limited'
                  | 'queue_full'
                  | 'range_too_large'
                  | 'compile_failed'
                  | 'compile_upstream_failed'
                  | 'secrets_unavailable'
                  | 'secret_missing'
                  | 'webhook_signature_missing'
                  | 'webhook_signature_invalid'
                  | 'database_unavailable'
                  | 'database_busy'
                  | 'draining'
                  | 'internal_error';
                details?: {
                  code: string;
                  message: string;
                  path: string;
                }[];
                message: string;
              };
            };
          };
        };
        /** @description Default Response */
        401: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              error: {
                /** @enum {string} */
                code:
                  | 'unauthorized'
                  | 'forbidden'
                  | 'webhook_secret_missing'
                  | 'webhook_secret_invalid'
                  | 'not_found'
                  | 'invalid_request'
                  | 'payload_too_large'
                  | 'unsupported_media_type'
                  | 'invalid_trigger_type'
                  | 'missing_trigger_config'
                  | 'unknown_trigger_config'
                  | 'invalid_cron'
                  | 'dangling_entry'
                  | 'duplicate_node_id'
                  | 'invalid_node_type'
                  | 'missing_required_param'
                  | 'unknown_param'
                  | 'invalid_param_type'
                  | 'invalid_enum_value'
                  | 'invalid_output_schema'
                  | 'invalid_edge'
                  | 'dangling_reference'
                  | 'invalid_template'
                  | 'invalid_secret_ref'
                  | 'invalid_usage'
                  | 'invalid_input_schema'
                  | 'workflow_already_exists'
                  | 'workflow_changed'
                  | 'workflow_not_published'
                  | 'idempotency_key_reused'
                  | 'approval_already_decided'
                  | 'run_already_terminal'
                  | 'run_not_finished'
                  | 'bulk_action_active'
                  | 'bulk_count_changed'
                  | 'retention_unavailable'
                  | 'feature_disabled'
                  | 'rate_limited'
                  | 'queue_full'
                  | 'range_too_large'
                  | 'compile_failed'
                  | 'compile_upstream_failed'
                  | 'secrets_unavailable'
                  | 'secret_missing'
                  | 'webhook_signature_missing'
                  | 'webhook_signature_invalid'
                  | 'database_unavailable'
                  | 'database_busy'
                  | 'draining'
                  | 'internal_error';
                details?: {
                  code: string;
                  message: string;
                  path: string;
                }[];
                message: string;
              };
            };
          };
        };
        /** @description Default Response */
        403: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              error: {
                /** @enum {string} */
                code:
                  | 'unauthorized'
                  | 'forbidden'
                  | 'webhook_secret_missing'
                  | 'webhook_secret_invalid'
                  | 'not_found'
                  | 'invalid_request'
                  | 'payload_too_large'
                  | 'unsupported_media_type'
                  | 'invalid_trigger_type'
                  | 'missing_trigger_config'
                  | 'unknown_trigger_config'
                  | 'invalid_cron'
                  | 'dangling_entry'
                  | 'duplicate_node_id'
                  | 'invalid_node_type'
                  | 'missing_required_param'
                  | 'unknown_param'
                  | 'invalid_param_type'
                  | 'invalid_enum_value'
                  | 'invalid_output_schema'
                  | 'invalid_edge'
                  | 'dangling_reference'
                  | 'invalid_template'
                  | 'invalid_secret_ref'
                  | 'invalid_usage'
                  | 'invalid_input_schema'
                  | 'workflow_already_exists'
                  | 'workflow_changed'
                  | 'workflow_not_published'
                  | 'idempotency_key_reused'
                  | 'approval_already_decided'
                  | 'run_already_terminal'
                  | 'run_not_finished'
                  | 'bulk_action_active'
                  | 'bulk_count_changed'
                  | 'retention_unavailable'
                  | 'feature_disabled'
                  | 'rate_limited'
                  | 'queue_full'
                  | 'range_too_large'
                  | 'compile_failed'
                  | 'compile_upstream_failed'
                  | 'secrets_unavailable'
                  | 'secret_missing'
                  | 'webhook_signature_missing'
                  | 'webhook_signature_invalid'
                  | 'database_unavailable'
                  | 'database_busy'
                  | 'draining'
                  | 'internal_error';
                details?: {
                  code: string;
                  message: string;
                  path: string;
                }[];
                message: string;
              };
            };
          };
        };
        /** @description Default Response */
        429: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              error: {
                /** @enum {string} */
                code:
                  | 'unauthorized'
                  | 'forbidden'
                  | 'webhook_secret_missing'
                  | 'webhook_secret_invalid'
                  | 'not_found'
                  | 'invalid_request'
                  | 'payload_too_large'
                  | 'unsupported_media_type'
                  | 'invalid_trigger_type'
                  | 'missing_trigger_config'
                  | 'unknown_trigger_config'
                  | 'invalid_cron'
                  | 'dangling_entry'
                  | 'duplicate_node_id'
                  | 'invalid_node_type'
                  | 'missing_required_param'
                  | 'unknown_param'
                  | 'invalid_param_type'
                  | 'invalid_enum_value'
                  | 'invalid_output_schema'
                  | 'invalid_edge'
                  | 'dangling_reference'
                  | 'invalid_template'
                  | 'invalid_secret_ref'
                  | 'invalid_usage'
                  | 'invalid_input_schema'
                  | 'workflow_already_exists'
                  | 'workflow_changed'
                  | 'workflow_not_published'
                  | 'idempotency_key_reused'
                  | 'approval_already_decided'
                  | 'run_already_terminal'
                  | 'run_not_finished'
                  | 'bulk_action_active'
                  | 'bulk_count_changed'
                  | 'retention_unavailable'
                  | 'feature_disabled'
                  | 'rate_limited'
                  | 'queue_full'
                  | 'range_too_large'
                  | 'compile_failed'
                  | 'compile_upstream_failed'
                  | 'secrets_unavailable'
                  | 'secret_missing'
                  | 'webhook_signature_missing'
                  | 'webhook_signature_invalid'
                  | 'database_unavailable'
                  | 'database_busy'
                  | 'draining'
                  | 'internal_error';
                details?: {
                  code: string;
                  message: string;
                  path: string;
                }[];
                message: string;
              };
            };
          };
        };
        /** @description Default Response */
        500: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              error: {
                /** @enum {string} */
                code:
                  | 'unauthorized'
                  | 'forbidden'
                  | 'webhook_secret_missing'
                  | 'webhook_secret_invalid'
                  | 'not_found'
                  | 'invalid_request'
                  | 'payload_too_large'
                  | 'unsupported_media_type'
                  | 'invalid_trigger_type'
                  | 'missing_trigger_config'
                  | 'unknown_trigger_config'
                  | 'invalid_cron'
                  | 'dangling_entry'
                  | 'duplicate_node_id'
                  | 'invalid_node_type'
                  | 'missing_required_param'
                  | 'unknown_param'
                  | 'invalid_param_type'
                  | 'invalid_enum_value'
                  | 'invalid_output_schema'
                  | 'invalid_edge'
                  | 'dangling_reference'
                  | 'invalid_template'
                  | 'invalid_secret_ref'
                  | 'invalid_usage'
                  | 'invalid_input_schema'
                  | 'workflow_already_exists'
                  | 'workflow_changed'
                  | 'workflow_not_published'
                  | 'idempotency_key_reused'
                  | 'approval_already_decided'
                  | 'run_already_terminal'
                  | 'run_not_finished'
                  | 'bulk_action_active'
                  | 'bulk_count_changed'
                  | 'retention_unavailable'
                  | 'feature_disabled'
                  | 'rate_limited'
                  | 'queue_full'
                  | 'range_too_large'
                  | 'compile_failed'
                  | 'compile_upstream_failed'
                  | 'secrets_unavailable'
                  | 'secret_missing'
                  | 'webhook_signature_missing'
                  | 'webhook_signature_invalid'
                  | 'database_unavailable'
                  | 'database_busy'
                  | 'draining'
                  | 'internal_error';
                details?: {
                  code: string;
                  message: string;
                  path: string;
                }[];
                message: string;
              };
            };
          };
        };
        /** @description Default Response */
        503: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              error: {
                /** @enum {string} */
                code:
                  | 'unauthorized'
                  | 'forbidden'
                  | 'webhook_secret_missing'
                  | 'webhook_secret_invalid'
                  | 'not_found'
                  | 'invalid_request'
                  | 'payload_too_large'
                  | 'unsupported_media_type'
                  | 'invalid_trigger_type'
                  | 'missing_trigger_config'
                  | 'unknown_trigger_config'
                  | 'invalid_cron'
                  | 'dangling_entry'
                  | 'duplicate_node_id'
                  | 'invalid_node_type'
                  | 'missing_required_param'
                  | 'unknown_param'
                  | 'invalid_param_type'
                  | 'invalid_enum_value'
                  | 'invalid_output_schema'
                  | 'invalid_edge'
                  | 'dangling_reference'
                  | 'invalid_template'
                  | 'invalid_secret_ref'
                  | 'invalid_usage'
                  | 'invalid_input_schema'
                  | 'workflow_already_exists'
                  | 'workflow_changed'
                  | 'workflow_not_published'
                  | 'idempotency_key_reused'
                  | 'approval_already_decided'
                  | 'run_already_terminal'
                  | 'run_not_finished'
                  | 'bulk_action_active'
                  | 'bulk_count_changed'
                  | 'retention_unavailable'
                  | 'feature_disabled'
                  | 'rate_limited'
                  | 'queue_full'
                  | 'range_too_large'
                  | 'compile_failed'
                  | 'compile_upstream_failed'
                  | 'secrets_unavailable'
                  | 'secret_missing'
                  | 'webhook_signature_missing'
                  | 'webhook_signature_invalid'
                  | 'database_unavailable'
                  | 'database_busy'
                  | 'draining'
                  | 'internal_error';
                details?: {
                  code: string;
                  message: string;
                  path: string;
                }[];
                message: string;
              };
            };
          };
        };
      };
    };
    put?: never;
    post?: never;
    delete?: never;
    options?: never;
    head?: never;
    patch?: never;
    trace?: never;
  };
  '/health': {
    parameters: {
      query?: never;
      header?: never;
      path?: never;
      cookie?: never;
    };
    get: {
      parameters: {
        query?: never;
        header?: never;
        path?: never;
        cookie?: never;
      };
      requestBody?: never;
      responses: {
        /** @description Default Response */
        200: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              /** @enum {string} */
              status: 'ok';
            };
          };
        };
      };
    };
    put?: never;
    post?: never;
    delete?: never;
    options?: never;
    head?: never;
    patch?: never;
    trace?: never;
  };
  '/hooks/{workflowId}': {
    parameters: {
      query?: never;
      header?: never;
      path?: never;
      cookie?: never;
    };
    get?: never;
    put?: never;
    /** @description A workflow whose trigger names `signing_secret` also needs a Standard Webhooks signature (webhook-id, webhook-timestamp, webhook-signature) by one of the two newest active versions of that secret. With `dedupe`, a repeated webhook-id replays the first run with `Idempotent-Replayed: true`. */
    post: {
      parameters: {
        query?: never;
        header?: {
          /** @description The message id; with `dedupe` on, a repeat replays the first run. */
          'webhook-id'?: string;
          /** @description `v1,<base64 HMAC-SHA256 of id.timestamp.body>`, several space-separated while rotating. */
          'webhook-signature'?: string;
          /** @description Unix seconds; refused when over 5 minutes from now. */
          'webhook-timestamp'?: string;
        };
        path: {
          workflowId: string;
        };
        cookie?: never;
      };
      requestBody: {
        content: {
          'application/json': {
            [key: string]: unknown;
          };
        };
      };
      responses: {
        /** @description Default Response */
        202: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              run_id: string;
              /** @enum {string} */
              status: 'queued';
            };
          };
        };
        /** @description Default Response */
        400: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              error: {
                /** @enum {string} */
                code:
                  | 'unauthorized'
                  | 'forbidden'
                  | 'webhook_secret_missing'
                  | 'webhook_secret_invalid'
                  | 'not_found'
                  | 'invalid_request'
                  | 'payload_too_large'
                  | 'unsupported_media_type'
                  | 'invalid_trigger_type'
                  | 'missing_trigger_config'
                  | 'unknown_trigger_config'
                  | 'invalid_cron'
                  | 'dangling_entry'
                  | 'duplicate_node_id'
                  | 'invalid_node_type'
                  | 'missing_required_param'
                  | 'unknown_param'
                  | 'invalid_param_type'
                  | 'invalid_enum_value'
                  | 'invalid_output_schema'
                  | 'invalid_edge'
                  | 'dangling_reference'
                  | 'invalid_template'
                  | 'invalid_secret_ref'
                  | 'invalid_usage'
                  | 'invalid_input_schema'
                  | 'workflow_already_exists'
                  | 'workflow_changed'
                  | 'workflow_not_published'
                  | 'idempotency_key_reused'
                  | 'approval_already_decided'
                  | 'run_already_terminal'
                  | 'run_not_finished'
                  | 'bulk_action_active'
                  | 'bulk_count_changed'
                  | 'retention_unavailable'
                  | 'feature_disabled'
                  | 'rate_limited'
                  | 'queue_full'
                  | 'range_too_large'
                  | 'compile_failed'
                  | 'compile_upstream_failed'
                  | 'secrets_unavailable'
                  | 'secret_missing'
                  | 'webhook_signature_missing'
                  | 'webhook_signature_invalid'
                  | 'database_unavailable'
                  | 'database_busy'
                  | 'draining'
                  | 'internal_error';
                details?: {
                  code: string;
                  message: string;
                  path: string;
                }[];
                message: string;
              };
            };
          };
        };
        /** @description Default Response */
        401: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              error: {
                /** @enum {string} */
                code:
                  | 'unauthorized'
                  | 'forbidden'
                  | 'webhook_secret_missing'
                  | 'webhook_secret_invalid'
                  | 'not_found'
                  | 'invalid_request'
                  | 'payload_too_large'
                  | 'unsupported_media_type'
                  | 'invalid_trigger_type'
                  | 'missing_trigger_config'
                  | 'unknown_trigger_config'
                  | 'invalid_cron'
                  | 'dangling_entry'
                  | 'duplicate_node_id'
                  | 'invalid_node_type'
                  | 'missing_required_param'
                  | 'unknown_param'
                  | 'invalid_param_type'
                  | 'invalid_enum_value'
                  | 'invalid_output_schema'
                  | 'invalid_edge'
                  | 'dangling_reference'
                  | 'invalid_template'
                  | 'invalid_secret_ref'
                  | 'invalid_usage'
                  | 'invalid_input_schema'
                  | 'workflow_already_exists'
                  | 'workflow_changed'
                  | 'workflow_not_published'
                  | 'idempotency_key_reused'
                  | 'approval_already_decided'
                  | 'run_already_terminal'
                  | 'run_not_finished'
                  | 'bulk_action_active'
                  | 'bulk_count_changed'
                  | 'retention_unavailable'
                  | 'feature_disabled'
                  | 'rate_limited'
                  | 'queue_full'
                  | 'range_too_large'
                  | 'compile_failed'
                  | 'compile_upstream_failed'
                  | 'secrets_unavailable'
                  | 'secret_missing'
                  | 'webhook_signature_missing'
                  | 'webhook_signature_invalid'
                  | 'database_unavailable'
                  | 'database_busy'
                  | 'draining'
                  | 'internal_error';
                details?: {
                  code: string;
                  message: string;
                  path: string;
                }[];
                message: string;
              };
            };
          };
        };
        /** @description Default Response */
        403: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              error: {
                /** @enum {string} */
                code:
                  | 'unauthorized'
                  | 'forbidden'
                  | 'webhook_secret_missing'
                  | 'webhook_secret_invalid'
                  | 'not_found'
                  | 'invalid_request'
                  | 'payload_too_large'
                  | 'unsupported_media_type'
                  | 'invalid_trigger_type'
                  | 'missing_trigger_config'
                  | 'unknown_trigger_config'
                  | 'invalid_cron'
                  | 'dangling_entry'
                  | 'duplicate_node_id'
                  | 'invalid_node_type'
                  | 'missing_required_param'
                  | 'unknown_param'
                  | 'invalid_param_type'
                  | 'invalid_enum_value'
                  | 'invalid_output_schema'
                  | 'invalid_edge'
                  | 'dangling_reference'
                  | 'invalid_template'
                  | 'invalid_secret_ref'
                  | 'invalid_usage'
                  | 'invalid_input_schema'
                  | 'workflow_already_exists'
                  | 'workflow_changed'
                  | 'workflow_not_published'
                  | 'idempotency_key_reused'
                  | 'approval_already_decided'
                  | 'run_already_terminal'
                  | 'run_not_finished'
                  | 'bulk_action_active'
                  | 'bulk_count_changed'
                  | 'retention_unavailable'
                  | 'feature_disabled'
                  | 'rate_limited'
                  | 'queue_full'
                  | 'range_too_large'
                  | 'compile_failed'
                  | 'compile_upstream_failed'
                  | 'secrets_unavailable'
                  | 'secret_missing'
                  | 'webhook_signature_missing'
                  | 'webhook_signature_invalid'
                  | 'database_unavailable'
                  | 'database_busy'
                  | 'draining'
                  | 'internal_error';
                details?: {
                  code: string;
                  message: string;
                  path: string;
                }[];
                message: string;
              };
            };
          };
        };
        /** @description Default Response */
        404: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              error: {
                /** @enum {string} */
                code:
                  | 'unauthorized'
                  | 'forbidden'
                  | 'webhook_secret_missing'
                  | 'webhook_secret_invalid'
                  | 'not_found'
                  | 'invalid_request'
                  | 'payload_too_large'
                  | 'unsupported_media_type'
                  | 'invalid_trigger_type'
                  | 'missing_trigger_config'
                  | 'unknown_trigger_config'
                  | 'invalid_cron'
                  | 'dangling_entry'
                  | 'duplicate_node_id'
                  | 'invalid_node_type'
                  | 'missing_required_param'
                  | 'unknown_param'
                  | 'invalid_param_type'
                  | 'invalid_enum_value'
                  | 'invalid_output_schema'
                  | 'invalid_edge'
                  | 'dangling_reference'
                  | 'invalid_template'
                  | 'invalid_secret_ref'
                  | 'invalid_usage'
                  | 'invalid_input_schema'
                  | 'workflow_already_exists'
                  | 'workflow_changed'
                  | 'workflow_not_published'
                  | 'idempotency_key_reused'
                  | 'approval_already_decided'
                  | 'run_already_terminal'
                  | 'run_not_finished'
                  | 'bulk_action_active'
                  | 'bulk_count_changed'
                  | 'retention_unavailable'
                  | 'feature_disabled'
                  | 'rate_limited'
                  | 'queue_full'
                  | 'range_too_large'
                  | 'compile_failed'
                  | 'compile_upstream_failed'
                  | 'secrets_unavailable'
                  | 'secret_missing'
                  | 'webhook_signature_missing'
                  | 'webhook_signature_invalid'
                  | 'database_unavailable'
                  | 'database_busy'
                  | 'draining'
                  | 'internal_error';
                details?: {
                  code: string;
                  message: string;
                  path: string;
                }[];
                message: string;
              };
            };
          };
        };
        /** @description Default Response */
        409: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              error: {
                /** @enum {string} */
                code:
                  | 'unauthorized'
                  | 'forbidden'
                  | 'webhook_secret_missing'
                  | 'webhook_secret_invalid'
                  | 'not_found'
                  | 'invalid_request'
                  | 'payload_too_large'
                  | 'unsupported_media_type'
                  | 'invalid_trigger_type'
                  | 'missing_trigger_config'
                  | 'unknown_trigger_config'
                  | 'invalid_cron'
                  | 'dangling_entry'
                  | 'duplicate_node_id'
                  | 'invalid_node_type'
                  | 'missing_required_param'
                  | 'unknown_param'
                  | 'invalid_param_type'
                  | 'invalid_enum_value'
                  | 'invalid_output_schema'
                  | 'invalid_edge'
                  | 'dangling_reference'
                  | 'invalid_template'
                  | 'invalid_secret_ref'
                  | 'invalid_usage'
                  | 'invalid_input_schema'
                  | 'workflow_already_exists'
                  | 'workflow_changed'
                  | 'workflow_not_published'
                  | 'idempotency_key_reused'
                  | 'approval_already_decided'
                  | 'run_already_terminal'
                  | 'run_not_finished'
                  | 'bulk_action_active'
                  | 'bulk_count_changed'
                  | 'retention_unavailable'
                  | 'feature_disabled'
                  | 'rate_limited'
                  | 'queue_full'
                  | 'range_too_large'
                  | 'compile_failed'
                  | 'compile_upstream_failed'
                  | 'secrets_unavailable'
                  | 'secret_missing'
                  | 'webhook_signature_missing'
                  | 'webhook_signature_invalid'
                  | 'database_unavailable'
                  | 'database_busy'
                  | 'draining'
                  | 'internal_error';
                details?: {
                  code: string;
                  message: string;
                  path: string;
                }[];
                message: string;
              };
            };
          };
        };
        /** @description Default Response */
        413: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              error: {
                /** @enum {string} */
                code:
                  | 'unauthorized'
                  | 'forbidden'
                  | 'webhook_secret_missing'
                  | 'webhook_secret_invalid'
                  | 'not_found'
                  | 'invalid_request'
                  | 'payload_too_large'
                  | 'unsupported_media_type'
                  | 'invalid_trigger_type'
                  | 'missing_trigger_config'
                  | 'unknown_trigger_config'
                  | 'invalid_cron'
                  | 'dangling_entry'
                  | 'duplicate_node_id'
                  | 'invalid_node_type'
                  | 'missing_required_param'
                  | 'unknown_param'
                  | 'invalid_param_type'
                  | 'invalid_enum_value'
                  | 'invalid_output_schema'
                  | 'invalid_edge'
                  | 'dangling_reference'
                  | 'invalid_template'
                  | 'invalid_secret_ref'
                  | 'invalid_usage'
                  | 'invalid_input_schema'
                  | 'workflow_already_exists'
                  | 'workflow_changed'
                  | 'workflow_not_published'
                  | 'idempotency_key_reused'
                  | 'approval_already_decided'
                  | 'run_already_terminal'
                  | 'run_not_finished'
                  | 'bulk_action_active'
                  | 'bulk_count_changed'
                  | 'retention_unavailable'
                  | 'feature_disabled'
                  | 'rate_limited'
                  | 'queue_full'
                  | 'range_too_large'
                  | 'compile_failed'
                  | 'compile_upstream_failed'
                  | 'secrets_unavailable'
                  | 'secret_missing'
                  | 'webhook_signature_missing'
                  | 'webhook_signature_invalid'
                  | 'database_unavailable'
                  | 'database_busy'
                  | 'draining'
                  | 'internal_error';
                details?: {
                  code: string;
                  message: string;
                  path: string;
                }[];
                message: string;
              };
            };
          };
        };
        /** @description Default Response */
        415: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              error: {
                /** @enum {string} */
                code:
                  | 'unauthorized'
                  | 'forbidden'
                  | 'webhook_secret_missing'
                  | 'webhook_secret_invalid'
                  | 'not_found'
                  | 'invalid_request'
                  | 'payload_too_large'
                  | 'unsupported_media_type'
                  | 'invalid_trigger_type'
                  | 'missing_trigger_config'
                  | 'unknown_trigger_config'
                  | 'invalid_cron'
                  | 'dangling_entry'
                  | 'duplicate_node_id'
                  | 'invalid_node_type'
                  | 'missing_required_param'
                  | 'unknown_param'
                  | 'invalid_param_type'
                  | 'invalid_enum_value'
                  | 'invalid_output_schema'
                  | 'invalid_edge'
                  | 'dangling_reference'
                  | 'invalid_template'
                  | 'invalid_secret_ref'
                  | 'invalid_usage'
                  | 'invalid_input_schema'
                  | 'workflow_already_exists'
                  | 'workflow_changed'
                  | 'workflow_not_published'
                  | 'idempotency_key_reused'
                  | 'approval_already_decided'
                  | 'run_already_terminal'
                  | 'run_not_finished'
                  | 'bulk_action_active'
                  | 'bulk_count_changed'
                  | 'retention_unavailable'
                  | 'feature_disabled'
                  | 'rate_limited'
                  | 'queue_full'
                  | 'range_too_large'
                  | 'compile_failed'
                  | 'compile_upstream_failed'
                  | 'secrets_unavailable'
                  | 'secret_missing'
                  | 'webhook_signature_missing'
                  | 'webhook_signature_invalid'
                  | 'database_unavailable'
                  | 'database_busy'
                  | 'draining'
                  | 'internal_error';
                details?: {
                  code: string;
                  message: string;
                  path: string;
                }[];
                message: string;
              };
            };
          };
        };
        /** @description Default Response */
        422: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              error: {
                /** @enum {string} */
                code:
                  | 'unauthorized'
                  | 'forbidden'
                  | 'webhook_secret_missing'
                  | 'webhook_secret_invalid'
                  | 'not_found'
                  | 'invalid_request'
                  | 'payload_too_large'
                  | 'unsupported_media_type'
                  | 'invalid_trigger_type'
                  | 'missing_trigger_config'
                  | 'unknown_trigger_config'
                  | 'invalid_cron'
                  | 'dangling_entry'
                  | 'duplicate_node_id'
                  | 'invalid_node_type'
                  | 'missing_required_param'
                  | 'unknown_param'
                  | 'invalid_param_type'
                  | 'invalid_enum_value'
                  | 'invalid_output_schema'
                  | 'invalid_edge'
                  | 'dangling_reference'
                  | 'invalid_template'
                  | 'invalid_secret_ref'
                  | 'invalid_usage'
                  | 'invalid_input_schema'
                  | 'workflow_already_exists'
                  | 'workflow_changed'
                  | 'workflow_not_published'
                  | 'idempotency_key_reused'
                  | 'approval_already_decided'
                  | 'run_already_terminal'
                  | 'run_not_finished'
                  | 'bulk_action_active'
                  | 'bulk_count_changed'
                  | 'retention_unavailable'
                  | 'feature_disabled'
                  | 'rate_limited'
                  | 'queue_full'
                  | 'range_too_large'
                  | 'compile_failed'
                  | 'compile_upstream_failed'
                  | 'secrets_unavailable'
                  | 'secret_missing'
                  | 'webhook_signature_missing'
                  | 'webhook_signature_invalid'
                  | 'database_unavailable'
                  | 'database_busy'
                  | 'draining'
                  | 'internal_error';
                details?: {
                  code: string;
                  message: string;
                  path: string;
                }[];
                message: string;
              };
            };
          };
        };
        /** @description Default Response */
        429: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              error: {
                /** @enum {string} */
                code:
                  | 'unauthorized'
                  | 'forbidden'
                  | 'webhook_secret_missing'
                  | 'webhook_secret_invalid'
                  | 'not_found'
                  | 'invalid_request'
                  | 'payload_too_large'
                  | 'unsupported_media_type'
                  | 'invalid_trigger_type'
                  | 'missing_trigger_config'
                  | 'unknown_trigger_config'
                  | 'invalid_cron'
                  | 'dangling_entry'
                  | 'duplicate_node_id'
                  | 'invalid_node_type'
                  | 'missing_required_param'
                  | 'unknown_param'
                  | 'invalid_param_type'
                  | 'invalid_enum_value'
                  | 'invalid_output_schema'
                  | 'invalid_edge'
                  | 'dangling_reference'
                  | 'invalid_template'
                  | 'invalid_secret_ref'
                  | 'invalid_usage'
                  | 'invalid_input_schema'
                  | 'workflow_already_exists'
                  | 'workflow_changed'
                  | 'workflow_not_published'
                  | 'idempotency_key_reused'
                  | 'approval_already_decided'
                  | 'run_already_terminal'
                  | 'run_not_finished'
                  | 'bulk_action_active'
                  | 'bulk_count_changed'
                  | 'retention_unavailable'
                  | 'feature_disabled'
                  | 'rate_limited'
                  | 'queue_full'
                  | 'range_too_large'
                  | 'compile_failed'
                  | 'compile_upstream_failed'
                  | 'secrets_unavailable'
                  | 'secret_missing'
                  | 'webhook_signature_missing'
                  | 'webhook_signature_invalid'
                  | 'database_unavailable'
                  | 'database_busy'
                  | 'draining'
                  | 'internal_error';
                details?: {
                  code: string;
                  message: string;
                  path: string;
                }[];
                message: string;
              };
            };
          };
        };
        /** @description Default Response */
        503: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              error: {
                /** @enum {string} */
                code:
                  | 'unauthorized'
                  | 'forbidden'
                  | 'webhook_secret_missing'
                  | 'webhook_secret_invalid'
                  | 'not_found'
                  | 'invalid_request'
                  | 'payload_too_large'
                  | 'unsupported_media_type'
                  | 'invalid_trigger_type'
                  | 'missing_trigger_config'
                  | 'unknown_trigger_config'
                  | 'invalid_cron'
                  | 'dangling_entry'
                  | 'duplicate_node_id'
                  | 'invalid_node_type'
                  | 'missing_required_param'
                  | 'unknown_param'
                  | 'invalid_param_type'
                  | 'invalid_enum_value'
                  | 'invalid_output_schema'
                  | 'invalid_edge'
                  | 'dangling_reference'
                  | 'invalid_template'
                  | 'invalid_secret_ref'
                  | 'invalid_usage'
                  | 'invalid_input_schema'
                  | 'workflow_already_exists'
                  | 'workflow_changed'
                  | 'workflow_not_published'
                  | 'idempotency_key_reused'
                  | 'approval_already_decided'
                  | 'run_already_terminal'
                  | 'run_not_finished'
                  | 'bulk_action_active'
                  | 'bulk_count_changed'
                  | 'retention_unavailable'
                  | 'feature_disabled'
                  | 'rate_limited'
                  | 'queue_full'
                  | 'range_too_large'
                  | 'compile_failed'
                  | 'compile_upstream_failed'
                  | 'secrets_unavailable'
                  | 'secret_missing'
                  | 'webhook_signature_missing'
                  | 'webhook_signature_invalid'
                  | 'database_unavailable'
                  | 'database_busy'
                  | 'draining'
                  | 'internal_error';
                details?: {
                  code: string;
                  message: string;
                  path: string;
                }[];
                message: string;
              };
            };
          };
        };
      };
    };
    delete?: never;
    options?: never;
    head?: never;
    patch?: never;
    trace?: never;
  };
  '/ops/flags': {
    parameters: {
      query?: never;
      header?: never;
      path?: never;
      cookie?: never;
    };
    /** @description This api process's RELAY_PROFILE and every feature flag it reads, with each value and whether it came from the env or the profile default. */
    get: {
      parameters: {
        query?: never;
        header?: never;
        path?: never;
        cookie?: never;
      };
      requestBody?: never;
      responses: {
        /** @description Default Response */
        200: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              flags: {
                description: string;
                /** @enum {string} */
                graded: 'settable' | 'forced_off';
                name: string;
                /** @enum {string} */
                source: 'default' | 'env';
                value: boolean;
              }[];
              /** @enum {string} */
              profile: 'graded' | 'production';
            };
          };
        };
        /** @description Default Response */
        401: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              error: {
                /** @enum {string} */
                code:
                  | 'unauthorized'
                  | 'forbidden'
                  | 'webhook_secret_missing'
                  | 'webhook_secret_invalid'
                  | 'not_found'
                  | 'invalid_request'
                  | 'payload_too_large'
                  | 'unsupported_media_type'
                  | 'invalid_trigger_type'
                  | 'missing_trigger_config'
                  | 'unknown_trigger_config'
                  | 'invalid_cron'
                  | 'dangling_entry'
                  | 'duplicate_node_id'
                  | 'invalid_node_type'
                  | 'missing_required_param'
                  | 'unknown_param'
                  | 'invalid_param_type'
                  | 'invalid_enum_value'
                  | 'invalid_output_schema'
                  | 'invalid_edge'
                  | 'dangling_reference'
                  | 'invalid_template'
                  | 'invalid_secret_ref'
                  | 'invalid_usage'
                  | 'invalid_input_schema'
                  | 'workflow_already_exists'
                  | 'workflow_changed'
                  | 'workflow_not_published'
                  | 'idempotency_key_reused'
                  | 'approval_already_decided'
                  | 'run_already_terminal'
                  | 'run_not_finished'
                  | 'bulk_action_active'
                  | 'bulk_count_changed'
                  | 'retention_unavailable'
                  | 'feature_disabled'
                  | 'rate_limited'
                  | 'queue_full'
                  | 'range_too_large'
                  | 'compile_failed'
                  | 'compile_upstream_failed'
                  | 'secrets_unavailable'
                  | 'secret_missing'
                  | 'webhook_signature_missing'
                  | 'webhook_signature_invalid'
                  | 'database_unavailable'
                  | 'database_busy'
                  | 'draining'
                  | 'internal_error';
                details?: {
                  code: string;
                  message: string;
                  path: string;
                }[];
                message: string;
              };
            };
          };
        };
        /** @description Default Response */
        500: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              error: {
                /** @enum {string} */
                code:
                  | 'unauthorized'
                  | 'forbidden'
                  | 'webhook_secret_missing'
                  | 'webhook_secret_invalid'
                  | 'not_found'
                  | 'invalid_request'
                  | 'payload_too_large'
                  | 'unsupported_media_type'
                  | 'invalid_trigger_type'
                  | 'missing_trigger_config'
                  | 'unknown_trigger_config'
                  | 'invalid_cron'
                  | 'dangling_entry'
                  | 'duplicate_node_id'
                  | 'invalid_node_type'
                  | 'missing_required_param'
                  | 'unknown_param'
                  | 'invalid_param_type'
                  | 'invalid_enum_value'
                  | 'invalid_output_schema'
                  | 'invalid_edge'
                  | 'dangling_reference'
                  | 'invalid_template'
                  | 'invalid_secret_ref'
                  | 'invalid_usage'
                  | 'invalid_input_schema'
                  | 'workflow_already_exists'
                  | 'workflow_changed'
                  | 'workflow_not_published'
                  | 'idempotency_key_reused'
                  | 'approval_already_decided'
                  | 'run_already_terminal'
                  | 'run_not_finished'
                  | 'bulk_action_active'
                  | 'bulk_count_changed'
                  | 'retention_unavailable'
                  | 'feature_disabled'
                  | 'rate_limited'
                  | 'queue_full'
                  | 'range_too_large'
                  | 'compile_failed'
                  | 'compile_upstream_failed'
                  | 'secrets_unavailable'
                  | 'secret_missing'
                  | 'webhook_signature_missing'
                  | 'webhook_signature_invalid'
                  | 'database_unavailable'
                  | 'database_busy'
                  | 'draining'
                  | 'internal_error';
                details?: {
                  code: string;
                  message: string;
                  path: string;
                }[];
                message: string;
              };
            };
          };
        };
        /** @description Default Response */
        503: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              error: {
                /** @enum {string} */
                code:
                  | 'unauthorized'
                  | 'forbidden'
                  | 'webhook_secret_missing'
                  | 'webhook_secret_invalid'
                  | 'not_found'
                  | 'invalid_request'
                  | 'payload_too_large'
                  | 'unsupported_media_type'
                  | 'invalid_trigger_type'
                  | 'missing_trigger_config'
                  | 'unknown_trigger_config'
                  | 'invalid_cron'
                  | 'dangling_entry'
                  | 'duplicate_node_id'
                  | 'invalid_node_type'
                  | 'missing_required_param'
                  | 'unknown_param'
                  | 'invalid_param_type'
                  | 'invalid_enum_value'
                  | 'invalid_output_schema'
                  | 'invalid_edge'
                  | 'dangling_reference'
                  | 'invalid_template'
                  | 'invalid_secret_ref'
                  | 'invalid_usage'
                  | 'invalid_input_schema'
                  | 'workflow_already_exists'
                  | 'workflow_changed'
                  | 'workflow_not_published'
                  | 'idempotency_key_reused'
                  | 'approval_already_decided'
                  | 'run_already_terminal'
                  | 'run_not_finished'
                  | 'bulk_action_active'
                  | 'bulk_count_changed'
                  | 'retention_unavailable'
                  | 'feature_disabled'
                  | 'rate_limited'
                  | 'queue_full'
                  | 'range_too_large'
                  | 'compile_failed'
                  | 'compile_upstream_failed'
                  | 'secrets_unavailable'
                  | 'secret_missing'
                  | 'webhook_signature_missing'
                  | 'webhook_signature_invalid'
                  | 'database_unavailable'
                  | 'database_busy'
                  | 'draining'
                  | 'internal_error';
                details?: {
                  code: string;
                  message: string;
                  path: string;
                }[];
                message: string;
              };
            };
          };
        };
      };
    };
    put?: never;
    post?: never;
    delete?: never;
    options?: never;
    head?: never;
    patch?: never;
    trace?: never;
  };
  '/ready': {
    parameters: {
      query?: never;
      header?: never;
      path?: never;
      cookie?: never;
    };
    get: {
      parameters: {
        query?: never;
        header?: never;
        path?: never;
        cookie?: never;
      };
      requestBody?: never;
      responses: {
        /** @description Default Response */
        200: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              /** @enum {string} */
              status: 'ready';
            };
          };
        };
        /** @description Default Response */
        503: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              error: {
                /** @enum {string} */
                code:
                  | 'unauthorized'
                  | 'forbidden'
                  | 'webhook_secret_missing'
                  | 'webhook_secret_invalid'
                  | 'not_found'
                  | 'invalid_request'
                  | 'payload_too_large'
                  | 'unsupported_media_type'
                  | 'invalid_trigger_type'
                  | 'missing_trigger_config'
                  | 'unknown_trigger_config'
                  | 'invalid_cron'
                  | 'dangling_entry'
                  | 'duplicate_node_id'
                  | 'invalid_node_type'
                  | 'missing_required_param'
                  | 'unknown_param'
                  | 'invalid_param_type'
                  | 'invalid_enum_value'
                  | 'invalid_output_schema'
                  | 'invalid_edge'
                  | 'dangling_reference'
                  | 'invalid_template'
                  | 'invalid_secret_ref'
                  | 'invalid_usage'
                  | 'invalid_input_schema'
                  | 'workflow_already_exists'
                  | 'workflow_changed'
                  | 'workflow_not_published'
                  | 'idempotency_key_reused'
                  | 'approval_already_decided'
                  | 'run_already_terminal'
                  | 'run_not_finished'
                  | 'bulk_action_active'
                  | 'bulk_count_changed'
                  | 'retention_unavailable'
                  | 'feature_disabled'
                  | 'rate_limited'
                  | 'queue_full'
                  | 'range_too_large'
                  | 'compile_failed'
                  | 'compile_upstream_failed'
                  | 'secrets_unavailable'
                  | 'secret_missing'
                  | 'webhook_signature_missing'
                  | 'webhook_signature_invalid'
                  | 'database_unavailable'
                  | 'database_busy'
                  | 'draining'
                  | 'internal_error';
                details?: {
                  code: string;
                  message: string;
                  path: string;
                }[];
                message: string;
              };
            };
          };
        };
      };
    };
    put?: never;
    post?: never;
    delete?: never;
    options?: never;
    head?: never;
    patch?: never;
    trace?: never;
  };
  '/runs': {
    parameters: {
      query?: never;
      header?: never;
      path?: never;
      cookie?: never;
    };
    /** @description Runs, newest first, keyset paged on (created_at, id). Follow next_cursor until it is null; a cursor this api did not issue is a 400. Rows carry no input or snapshot. Filters combine with AND; keep them the same while following a cursor. */
    get: {
      parameters: {
        query?: {
          /** @description Only runs created at or after this time */
          createdFrom?: string & (unknown & unknown);
          /** @description Only runs created before this time */
          createdTo?: string & (unknown & unknown);
          /** @description The previous page's next_cursor, passed back unchanged; opaque */
          cursor?: string;
          /** @description Only runs that ended with this error.code */
          errorCode?: string;
          /** @description Only runs whose run_id starts with this */
          idPrefix?: string;
          /** @description Rows per page, 1 to 200; default 50 */
          limit?: string;
          /** @description Only runs in one of these statuses, comma-separated (REQ-225) */
          status?: string;
          /** @description Only runs started this way */
          trigger?: 'manual' | 'webhook' | 'schedule';
          /** @description Only runs of this workflow */
          workflowId?: string;
        };
        header?: never;
        path?: never;
        cookie?: never;
      };
      requestBody?: never;
      responses: {
        /** @description Default Response */
        200: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              /** @description Pass back as cursor for the next page; null on the last page */
              next_cursor: string | null;
              /** @description Newest first */
              runs: {
                /** Format: date-time */
                created_at: string;
                duration_ms: number | null;
                error: {
                  code: string;
                  message: string;
                  node_id?: string;
                } | null;
                finished_at: string | null;
                run_id: string;
                started_at: string | null;
                /** @enum {string} */
                status:
                  'queued' | 'running' | 'waiting_approval' | 'succeeded' | 'failed' | 'cancelled';
                /** @enum {string} */
                trigger_type: 'manual' | 'webhook' | 'schedule';
                workflow_id: string;
                workflow_name: string;
              }[];
            };
          };
        };
        /** @description Default Response */
        400: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              error: {
                /** @enum {string} */
                code:
                  | 'unauthorized'
                  | 'forbidden'
                  | 'webhook_secret_missing'
                  | 'webhook_secret_invalid'
                  | 'not_found'
                  | 'invalid_request'
                  | 'payload_too_large'
                  | 'unsupported_media_type'
                  | 'invalid_trigger_type'
                  | 'missing_trigger_config'
                  | 'unknown_trigger_config'
                  | 'invalid_cron'
                  | 'dangling_entry'
                  | 'duplicate_node_id'
                  | 'invalid_node_type'
                  | 'missing_required_param'
                  | 'unknown_param'
                  | 'invalid_param_type'
                  | 'invalid_enum_value'
                  | 'invalid_output_schema'
                  | 'invalid_edge'
                  | 'dangling_reference'
                  | 'invalid_template'
                  | 'invalid_secret_ref'
                  | 'invalid_usage'
                  | 'invalid_input_schema'
                  | 'workflow_already_exists'
                  | 'workflow_changed'
                  | 'workflow_not_published'
                  | 'idempotency_key_reused'
                  | 'approval_already_decided'
                  | 'run_already_terminal'
                  | 'run_not_finished'
                  | 'bulk_action_active'
                  | 'bulk_count_changed'
                  | 'retention_unavailable'
                  | 'feature_disabled'
                  | 'rate_limited'
                  | 'queue_full'
                  | 'range_too_large'
                  | 'compile_failed'
                  | 'compile_upstream_failed'
                  | 'secrets_unavailable'
                  | 'secret_missing'
                  | 'webhook_signature_missing'
                  | 'webhook_signature_invalid'
                  | 'database_unavailable'
                  | 'database_busy'
                  | 'draining'
                  | 'internal_error';
                details?: {
                  code: string;
                  message: string;
                  path: string;
                }[];
                message: string;
              };
            };
          };
        };
        /** @description Default Response */
        401: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              error: {
                /** @enum {string} */
                code:
                  | 'unauthorized'
                  | 'forbidden'
                  | 'webhook_secret_missing'
                  | 'webhook_secret_invalid'
                  | 'not_found'
                  | 'invalid_request'
                  | 'payload_too_large'
                  | 'unsupported_media_type'
                  | 'invalid_trigger_type'
                  | 'missing_trigger_config'
                  | 'unknown_trigger_config'
                  | 'invalid_cron'
                  | 'dangling_entry'
                  | 'duplicate_node_id'
                  | 'invalid_node_type'
                  | 'missing_required_param'
                  | 'unknown_param'
                  | 'invalid_param_type'
                  | 'invalid_enum_value'
                  | 'invalid_output_schema'
                  | 'invalid_edge'
                  | 'dangling_reference'
                  | 'invalid_template'
                  | 'invalid_secret_ref'
                  | 'invalid_usage'
                  | 'invalid_input_schema'
                  | 'workflow_already_exists'
                  | 'workflow_changed'
                  | 'workflow_not_published'
                  | 'idempotency_key_reused'
                  | 'approval_already_decided'
                  | 'run_already_terminal'
                  | 'run_not_finished'
                  | 'bulk_action_active'
                  | 'bulk_count_changed'
                  | 'retention_unavailable'
                  | 'feature_disabled'
                  | 'rate_limited'
                  | 'queue_full'
                  | 'range_too_large'
                  | 'compile_failed'
                  | 'compile_upstream_failed'
                  | 'secrets_unavailable'
                  | 'secret_missing'
                  | 'webhook_signature_missing'
                  | 'webhook_signature_invalid'
                  | 'database_unavailable'
                  | 'database_busy'
                  | 'draining'
                  | 'internal_error';
                details?: {
                  code: string;
                  message: string;
                  path: string;
                }[];
                message: string;
              };
            };
          };
        };
        /** @description Default Response */
        500: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              error: {
                /** @enum {string} */
                code:
                  | 'unauthorized'
                  | 'forbidden'
                  | 'webhook_secret_missing'
                  | 'webhook_secret_invalid'
                  | 'not_found'
                  | 'invalid_request'
                  | 'payload_too_large'
                  | 'unsupported_media_type'
                  | 'invalid_trigger_type'
                  | 'missing_trigger_config'
                  | 'unknown_trigger_config'
                  | 'invalid_cron'
                  | 'dangling_entry'
                  | 'duplicate_node_id'
                  | 'invalid_node_type'
                  | 'missing_required_param'
                  | 'unknown_param'
                  | 'invalid_param_type'
                  | 'invalid_enum_value'
                  | 'invalid_output_schema'
                  | 'invalid_edge'
                  | 'dangling_reference'
                  | 'invalid_template'
                  | 'invalid_secret_ref'
                  | 'invalid_usage'
                  | 'invalid_input_schema'
                  | 'workflow_already_exists'
                  | 'workflow_changed'
                  | 'workflow_not_published'
                  | 'idempotency_key_reused'
                  | 'approval_already_decided'
                  | 'run_already_terminal'
                  | 'run_not_finished'
                  | 'bulk_action_active'
                  | 'bulk_count_changed'
                  | 'retention_unavailable'
                  | 'feature_disabled'
                  | 'rate_limited'
                  | 'queue_full'
                  | 'range_too_large'
                  | 'compile_failed'
                  | 'compile_upstream_failed'
                  | 'secrets_unavailable'
                  | 'secret_missing'
                  | 'webhook_signature_missing'
                  | 'webhook_signature_invalid'
                  | 'database_unavailable'
                  | 'database_busy'
                  | 'draining'
                  | 'internal_error';
                details?: {
                  code: string;
                  message: string;
                  path: string;
                }[];
                message: string;
              };
            };
          };
        };
        /** @description Default Response */
        503: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              error: {
                /** @enum {string} */
                code:
                  | 'unauthorized'
                  | 'forbidden'
                  | 'webhook_secret_missing'
                  | 'webhook_secret_invalid'
                  | 'not_found'
                  | 'invalid_request'
                  | 'payload_too_large'
                  | 'unsupported_media_type'
                  | 'invalid_trigger_type'
                  | 'missing_trigger_config'
                  | 'unknown_trigger_config'
                  | 'invalid_cron'
                  | 'dangling_entry'
                  | 'duplicate_node_id'
                  | 'invalid_node_type'
                  | 'missing_required_param'
                  | 'unknown_param'
                  | 'invalid_param_type'
                  | 'invalid_enum_value'
                  | 'invalid_output_schema'
                  | 'invalid_edge'
                  | 'dangling_reference'
                  | 'invalid_template'
                  | 'invalid_secret_ref'
                  | 'invalid_usage'
                  | 'invalid_input_schema'
                  | 'workflow_already_exists'
                  | 'workflow_changed'
                  | 'workflow_not_published'
                  | 'idempotency_key_reused'
                  | 'approval_already_decided'
                  | 'run_already_terminal'
                  | 'run_not_finished'
                  | 'bulk_action_active'
                  | 'bulk_count_changed'
                  | 'retention_unavailable'
                  | 'feature_disabled'
                  | 'rate_limited'
                  | 'queue_full'
                  | 'range_too_large'
                  | 'compile_failed'
                  | 'compile_upstream_failed'
                  | 'secrets_unavailable'
                  | 'secret_missing'
                  | 'webhook_signature_missing'
                  | 'webhook_signature_invalid'
                  | 'database_unavailable'
                  | 'database_busy'
                  | 'draining'
                  | 'internal_error';
                details?: {
                  code: string;
                  message: string;
                  path: string;
                }[];
                message: string;
              };
            };
          };
        };
      };
    };
    put?: never;
    post?: never;
    delete?: never;
    options?: never;
    head?: never;
    patch?: never;
    trace?: never;
  };
  '/runs/{runId}': {
    parameters: {
      query?: never;
      header?: never;
      path?: never;
      cookie?: never;
    };
    /** @description The run and its trace. steps=summary leaves out each step input, output and attempts; read one step in full from /runs/{runId}/steps/{stepSeq}. */
    get: {
      parameters: {
        query?: {
          /** @description summary leaves out step input, output and attempts; default full */
          steps?: 'full' | 'summary';
        };
        header?: never;
        path: {
          runId: string;
        };
        cookie?: never;
      };
      requestBody?: never;
      responses: {
        /** @description Default Response */
        200: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json':
              | {
                  ai_tokens_used: number;
                  cancel_requested_at: string | null;
                  /** Format: date-time */
                  created_at: string;
                  current_node_id: string | null;
                  definition: {
                    description?: string;
                    entry: string;
                    id: string;
                    limits: {
                      max_ai_tokens?: number;
                      max_steps: number;
                      timeout_seconds?: number;
                    };
                    name: string;
                    nodes: {
                      id: string;
                      next?: string | null;
                      on_false?: string | null;
                      on_true?: string | null;
                      params?: {
                        [key: string]: unknown;
                      };
                      type: string;
                    }[];
                    trigger: {
                      catch_up?: string;
                      cron?: string;
                      dedupe?: boolean;
                      overlap?: string;
                      priority?: string;
                      /** @enum {string} */
                      secret?: '[Redacted]';
                      signing_secret?: string;
                      timezone?: string;
                      type: string;
                    };
                    usage?: {
                      /** @description Sample inputs; each must match input_schema */
                      examples?: {
                        input: {
                          [key: string]: unknown;
                        };
                        name: string;
                      }[];
                      /** @description JSON Schema (draft 2020-12) for `trigger.body`, at most 8 KiB: an object root, and only type, properties, required, additionalProperties, items, enum and const of scalars, format (date, time, date-time, duration, email, hostname, ipv4, ipv6, uri, uuid), size and number limits, title, description and $comment; up to 16 levels, 100 properties and 100 enum values per subschema */
                      input_schema?: {
                        [key: string]: unknown;
                      };
                      /** @description What a finished run produces or changes */
                      returns?: string;
                      /** @description One paragraph: the situation this workflow is for, and what it is not for */
                      when_to_use: string;
                    };
                  };
                  duration_ms: number | null;
                  error: {
                    code: string;
                    message: string;
                    node_id?: string;
                  } | null;
                  finished_at: string | null;
                  input: {
                    [key: string]: unknown;
                  };
                  max_steps: number;
                  rerun_of?: string;
                  run_id: string;
                  started_at: string | null;
                  /** @enum {string} */
                  status:
                    | 'queued'
                    | 'running'
                    | 'waiting_approval'
                    | 'succeeded'
                    | 'failed'
                    | 'cancelled';
                  steps: {
                    approval_id: string | null;
                    attempt: number;
                    attempts: (
                      | {
                          call: 1 | 2;
                          finish_reason: string;
                          /** @enum {string} */
                          kind: 'ai_call';
                          messages: {
                            content: string;
                            role: string;
                          }[];
                          meta?: {
                            [key: string]: string;
                          };
                          model_requested: string;
                          model_returned: string;
                          prompt_version: string;
                          raw_text: string;
                          tokens: {
                            completion: number;
                            prompt: number;
                          };
                          validation_errors: string[];
                        }
                      | {
                          error_code?: string;
                          /** @enum {string} */
                          kind: 'http_call';
                          replayed: boolean;
                          status: number | null;
                        }
                    )[];
                    duration_ms: number | null;
                    error: {
                      body?: unknown;
                      code: string;
                      message: string;
                      status?: number;
                    } | null;
                    finished_at: string | null;
                    idempotency_key: string | null;
                    input: unknown;
                    next_attempt_at: string | null;
                    node_id: string;
                    output: unknown;
                    resume_at: string | null;
                    /** Format: date-time */
                    started_at: string;
                    /** @enum {string} */
                    status:
                      | 'dispatching'
                      | 'retry_wait'
                      | 'waiting'
                      | 'succeeded'
                      | 'failed'
                      | 'cancelled';
                    step_seq: number;
                    tokens: {
                      completion: number;
                      prompt: number;
                    } | null;
                    type: string;
                  }[];
                  steps_executed: number;
                  /** @enum {string} */
                  trigger_type: 'manual' | 'webhook' | 'schedule';
                  workflow_id: string;
                  workflow_name: string;
                }
              | {
                  ai_tokens_used: number;
                  cancel_requested_at: string | null;
                  /** Format: date-time */
                  created_at: string;
                  current_node_id: string | null;
                  definition: {
                    description?: string;
                    entry: string;
                    id: string;
                    limits: {
                      max_ai_tokens?: number;
                      max_steps: number;
                      timeout_seconds?: number;
                    };
                    name: string;
                    nodes: {
                      id: string;
                      next?: string | null;
                      on_false?: string | null;
                      on_true?: string | null;
                      params?: {
                        [key: string]: unknown;
                      };
                      type: string;
                    }[];
                    trigger: {
                      catch_up?: string;
                      cron?: string;
                      dedupe?: boolean;
                      overlap?: string;
                      priority?: string;
                      /** @enum {string} */
                      secret?: '[Redacted]';
                      signing_secret?: string;
                      timezone?: string;
                      type: string;
                    };
                    usage?: {
                      /** @description Sample inputs; each must match input_schema */
                      examples?: {
                        input: {
                          [key: string]: unknown;
                        };
                        name: string;
                      }[];
                      /** @description JSON Schema (draft 2020-12) for `trigger.body`, at most 8 KiB: an object root, and only type, properties, required, additionalProperties, items, enum and const of scalars, format (date, time, date-time, duration, email, hostname, ipv4, ipv6, uri, uuid), size and number limits, title, description and $comment; up to 16 levels, 100 properties and 100 enum values per subschema */
                      input_schema?: {
                        [key: string]: unknown;
                      };
                      /** @description What a finished run produces or changes */
                      returns?: string;
                      /** @description One paragraph: the situation this workflow is for, and what it is not for */
                      when_to_use: string;
                    };
                  };
                  duration_ms: number | null;
                  error: {
                    code: string;
                    message: string;
                    node_id?: string;
                  } | null;
                  finished_at: string | null;
                  input: {
                    [key: string]: unknown;
                  };
                  max_steps: number;
                  rerun_of?: string;
                  run_id: string;
                  started_at: string | null;
                  /** @enum {string} */
                  status:
                    | 'queued'
                    | 'running'
                    | 'waiting_approval'
                    | 'succeeded'
                    | 'failed'
                    | 'cancelled';
                  steps: {
                    approval_id: string | null;
                    attempt: number;
                    duration_ms: number | null;
                    error: {
                      body?: unknown;
                      code: string;
                      message: string;
                      status?: number;
                    } | null;
                    finished_at: string | null;
                    idempotency_key: string | null;
                    next_attempt_at: string | null;
                    node_id: string;
                    resume_at: string | null;
                    /** Format: date-time */
                    started_at: string;
                    /** @enum {string} */
                    status:
                      | 'dispatching'
                      | 'retry_wait'
                      | 'waiting'
                      | 'succeeded'
                      | 'failed'
                      | 'cancelled';
                    step_seq: number;
                    tokens: {
                      completion: number;
                      prompt: number;
                    } | null;
                    type: string;
                  }[];
                  steps_executed: number;
                  /** @enum {string} */
                  trigger_type: 'manual' | 'webhook' | 'schedule';
                  workflow_id: string;
                  workflow_name: string;
                };
          };
        };
        /** @description Default Response */
        400: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              error: {
                /** @enum {string} */
                code:
                  | 'unauthorized'
                  | 'forbidden'
                  | 'webhook_secret_missing'
                  | 'webhook_secret_invalid'
                  | 'not_found'
                  | 'invalid_request'
                  | 'payload_too_large'
                  | 'unsupported_media_type'
                  | 'invalid_trigger_type'
                  | 'missing_trigger_config'
                  | 'unknown_trigger_config'
                  | 'invalid_cron'
                  | 'dangling_entry'
                  | 'duplicate_node_id'
                  | 'invalid_node_type'
                  | 'missing_required_param'
                  | 'unknown_param'
                  | 'invalid_param_type'
                  | 'invalid_enum_value'
                  | 'invalid_output_schema'
                  | 'invalid_edge'
                  | 'dangling_reference'
                  | 'invalid_template'
                  | 'invalid_secret_ref'
                  | 'invalid_usage'
                  | 'invalid_input_schema'
                  | 'workflow_already_exists'
                  | 'workflow_changed'
                  | 'workflow_not_published'
                  | 'idempotency_key_reused'
                  | 'approval_already_decided'
                  | 'run_already_terminal'
                  | 'run_not_finished'
                  | 'bulk_action_active'
                  | 'bulk_count_changed'
                  | 'retention_unavailable'
                  | 'feature_disabled'
                  | 'rate_limited'
                  | 'queue_full'
                  | 'range_too_large'
                  | 'compile_failed'
                  | 'compile_upstream_failed'
                  | 'secrets_unavailable'
                  | 'secret_missing'
                  | 'webhook_signature_missing'
                  | 'webhook_signature_invalid'
                  | 'database_unavailable'
                  | 'database_busy'
                  | 'draining'
                  | 'internal_error';
                details?: {
                  code: string;
                  message: string;
                  path: string;
                }[];
                message: string;
              };
            };
          };
        };
        /** @description Default Response */
        401: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              error: {
                /** @enum {string} */
                code:
                  | 'unauthorized'
                  | 'forbidden'
                  | 'webhook_secret_missing'
                  | 'webhook_secret_invalid'
                  | 'not_found'
                  | 'invalid_request'
                  | 'payload_too_large'
                  | 'unsupported_media_type'
                  | 'invalid_trigger_type'
                  | 'missing_trigger_config'
                  | 'unknown_trigger_config'
                  | 'invalid_cron'
                  | 'dangling_entry'
                  | 'duplicate_node_id'
                  | 'invalid_node_type'
                  | 'missing_required_param'
                  | 'unknown_param'
                  | 'invalid_param_type'
                  | 'invalid_enum_value'
                  | 'invalid_output_schema'
                  | 'invalid_edge'
                  | 'dangling_reference'
                  | 'invalid_template'
                  | 'invalid_secret_ref'
                  | 'invalid_usage'
                  | 'invalid_input_schema'
                  | 'workflow_already_exists'
                  | 'workflow_changed'
                  | 'workflow_not_published'
                  | 'idempotency_key_reused'
                  | 'approval_already_decided'
                  | 'run_already_terminal'
                  | 'run_not_finished'
                  | 'bulk_action_active'
                  | 'bulk_count_changed'
                  | 'retention_unavailable'
                  | 'feature_disabled'
                  | 'rate_limited'
                  | 'queue_full'
                  | 'range_too_large'
                  | 'compile_failed'
                  | 'compile_upstream_failed'
                  | 'secrets_unavailable'
                  | 'secret_missing'
                  | 'webhook_signature_missing'
                  | 'webhook_signature_invalid'
                  | 'database_unavailable'
                  | 'database_busy'
                  | 'draining'
                  | 'internal_error';
                details?: {
                  code: string;
                  message: string;
                  path: string;
                }[];
                message: string;
              };
            };
          };
        };
        /** @description Default Response */
        404: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              error: {
                /** @enum {string} */
                code:
                  | 'unauthorized'
                  | 'forbidden'
                  | 'webhook_secret_missing'
                  | 'webhook_secret_invalid'
                  | 'not_found'
                  | 'invalid_request'
                  | 'payload_too_large'
                  | 'unsupported_media_type'
                  | 'invalid_trigger_type'
                  | 'missing_trigger_config'
                  | 'unknown_trigger_config'
                  | 'invalid_cron'
                  | 'dangling_entry'
                  | 'duplicate_node_id'
                  | 'invalid_node_type'
                  | 'missing_required_param'
                  | 'unknown_param'
                  | 'invalid_param_type'
                  | 'invalid_enum_value'
                  | 'invalid_output_schema'
                  | 'invalid_edge'
                  | 'dangling_reference'
                  | 'invalid_template'
                  | 'invalid_secret_ref'
                  | 'invalid_usage'
                  | 'invalid_input_schema'
                  | 'workflow_already_exists'
                  | 'workflow_changed'
                  | 'workflow_not_published'
                  | 'idempotency_key_reused'
                  | 'approval_already_decided'
                  | 'run_already_terminal'
                  | 'run_not_finished'
                  | 'bulk_action_active'
                  | 'bulk_count_changed'
                  | 'retention_unavailable'
                  | 'feature_disabled'
                  | 'rate_limited'
                  | 'queue_full'
                  | 'range_too_large'
                  | 'compile_failed'
                  | 'compile_upstream_failed'
                  | 'secrets_unavailable'
                  | 'secret_missing'
                  | 'webhook_signature_missing'
                  | 'webhook_signature_invalid'
                  | 'database_unavailable'
                  | 'database_busy'
                  | 'draining'
                  | 'internal_error';
                details?: {
                  code: string;
                  message: string;
                  path: string;
                }[];
                message: string;
              };
            };
          };
        };
        /** @description Default Response */
        500: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              error: {
                /** @enum {string} */
                code:
                  | 'unauthorized'
                  | 'forbidden'
                  | 'webhook_secret_missing'
                  | 'webhook_secret_invalid'
                  | 'not_found'
                  | 'invalid_request'
                  | 'payload_too_large'
                  | 'unsupported_media_type'
                  | 'invalid_trigger_type'
                  | 'missing_trigger_config'
                  | 'unknown_trigger_config'
                  | 'invalid_cron'
                  | 'dangling_entry'
                  | 'duplicate_node_id'
                  | 'invalid_node_type'
                  | 'missing_required_param'
                  | 'unknown_param'
                  | 'invalid_param_type'
                  | 'invalid_enum_value'
                  | 'invalid_output_schema'
                  | 'invalid_edge'
                  | 'dangling_reference'
                  | 'invalid_template'
                  | 'invalid_secret_ref'
                  | 'invalid_usage'
                  | 'invalid_input_schema'
                  | 'workflow_already_exists'
                  | 'workflow_changed'
                  | 'workflow_not_published'
                  | 'idempotency_key_reused'
                  | 'approval_already_decided'
                  | 'run_already_terminal'
                  | 'run_not_finished'
                  | 'bulk_action_active'
                  | 'bulk_count_changed'
                  | 'retention_unavailable'
                  | 'feature_disabled'
                  | 'rate_limited'
                  | 'queue_full'
                  | 'range_too_large'
                  | 'compile_failed'
                  | 'compile_upstream_failed'
                  | 'secrets_unavailable'
                  | 'secret_missing'
                  | 'webhook_signature_missing'
                  | 'webhook_signature_invalid'
                  | 'database_unavailable'
                  | 'database_busy'
                  | 'draining'
                  | 'internal_error';
                details?: {
                  code: string;
                  message: string;
                  path: string;
                }[];
                message: string;
              };
            };
          };
        };
        /** @description Default Response */
        503: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              error: {
                /** @enum {string} */
                code:
                  | 'unauthorized'
                  | 'forbidden'
                  | 'webhook_secret_missing'
                  | 'webhook_secret_invalid'
                  | 'not_found'
                  | 'invalid_request'
                  | 'payload_too_large'
                  | 'unsupported_media_type'
                  | 'invalid_trigger_type'
                  | 'missing_trigger_config'
                  | 'unknown_trigger_config'
                  | 'invalid_cron'
                  | 'dangling_entry'
                  | 'duplicate_node_id'
                  | 'invalid_node_type'
                  | 'missing_required_param'
                  | 'unknown_param'
                  | 'invalid_param_type'
                  | 'invalid_enum_value'
                  | 'invalid_output_schema'
                  | 'invalid_edge'
                  | 'dangling_reference'
                  | 'invalid_template'
                  | 'invalid_secret_ref'
                  | 'invalid_usage'
                  | 'invalid_input_schema'
                  | 'workflow_already_exists'
                  | 'workflow_changed'
                  | 'workflow_not_published'
                  | 'idempotency_key_reused'
                  | 'approval_already_decided'
                  | 'run_already_terminal'
                  | 'run_not_finished'
                  | 'bulk_action_active'
                  | 'bulk_count_changed'
                  | 'retention_unavailable'
                  | 'feature_disabled'
                  | 'rate_limited'
                  | 'queue_full'
                  | 'range_too_large'
                  | 'compile_failed'
                  | 'compile_upstream_failed'
                  | 'secrets_unavailable'
                  | 'secret_missing'
                  | 'webhook_signature_missing'
                  | 'webhook_signature_invalid'
                  | 'database_unavailable'
                  | 'database_busy'
                  | 'draining'
                  | 'internal_error';
                details?: {
                  code: string;
                  message: string;
                  path: string;
                }[];
                message: string;
              };
            };
          };
        };
      };
    };
    put?: never;
    post?: never;
    delete?: never;
    options?: never;
    head?: never;
    patch?: never;
    trace?: never;
  };
  '/runs/{runId}/cancel': {
    parameters: {
      query?: never;
      header?: never;
      path?: never;
      cookie?: never;
    };
    get?: never;
    put?: never;
    post: {
      parameters: {
        query?: never;
        header?: never;
        path: {
          runId: string;
        };
        cookie?: never;
      };
      requestBody: {
        content: {
          'application/json': Record<string, never> | null;
        };
      };
      responses: {
        /** @description Default Response */
        200: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              cancel_requested_at: string | null;
              run_id: string;
              /** @enum {string} */
              status:
                'queued' | 'running' | 'waiting_approval' | 'succeeded' | 'failed' | 'cancelled';
            };
          };
        };
        /** @description Default Response */
        202: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              cancel_requested_at: string | null;
              run_id: string;
              /** @enum {string} */
              status:
                'queued' | 'running' | 'waiting_approval' | 'succeeded' | 'failed' | 'cancelled';
            };
          };
        };
        /** @description Default Response */
        400: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              error: {
                /** @enum {string} */
                code:
                  | 'unauthorized'
                  | 'forbidden'
                  | 'webhook_secret_missing'
                  | 'webhook_secret_invalid'
                  | 'not_found'
                  | 'invalid_request'
                  | 'payload_too_large'
                  | 'unsupported_media_type'
                  | 'invalid_trigger_type'
                  | 'missing_trigger_config'
                  | 'unknown_trigger_config'
                  | 'invalid_cron'
                  | 'dangling_entry'
                  | 'duplicate_node_id'
                  | 'invalid_node_type'
                  | 'missing_required_param'
                  | 'unknown_param'
                  | 'invalid_param_type'
                  | 'invalid_enum_value'
                  | 'invalid_output_schema'
                  | 'invalid_edge'
                  | 'dangling_reference'
                  | 'invalid_template'
                  | 'invalid_secret_ref'
                  | 'invalid_usage'
                  | 'invalid_input_schema'
                  | 'workflow_already_exists'
                  | 'workflow_changed'
                  | 'workflow_not_published'
                  | 'idempotency_key_reused'
                  | 'approval_already_decided'
                  | 'run_already_terminal'
                  | 'run_not_finished'
                  | 'bulk_action_active'
                  | 'bulk_count_changed'
                  | 'retention_unavailable'
                  | 'feature_disabled'
                  | 'rate_limited'
                  | 'queue_full'
                  | 'range_too_large'
                  | 'compile_failed'
                  | 'compile_upstream_failed'
                  | 'secrets_unavailable'
                  | 'secret_missing'
                  | 'webhook_signature_missing'
                  | 'webhook_signature_invalid'
                  | 'database_unavailable'
                  | 'database_busy'
                  | 'draining'
                  | 'internal_error';
                details?: {
                  code: string;
                  message: string;
                  path: string;
                }[];
                message: string;
              };
            };
          };
        };
        /** @description Default Response */
        401: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              error: {
                /** @enum {string} */
                code:
                  | 'unauthorized'
                  | 'forbidden'
                  | 'webhook_secret_missing'
                  | 'webhook_secret_invalid'
                  | 'not_found'
                  | 'invalid_request'
                  | 'payload_too_large'
                  | 'unsupported_media_type'
                  | 'invalid_trigger_type'
                  | 'missing_trigger_config'
                  | 'unknown_trigger_config'
                  | 'invalid_cron'
                  | 'dangling_entry'
                  | 'duplicate_node_id'
                  | 'invalid_node_type'
                  | 'missing_required_param'
                  | 'unknown_param'
                  | 'invalid_param_type'
                  | 'invalid_enum_value'
                  | 'invalid_output_schema'
                  | 'invalid_edge'
                  | 'dangling_reference'
                  | 'invalid_template'
                  | 'invalid_secret_ref'
                  | 'invalid_usage'
                  | 'invalid_input_schema'
                  | 'workflow_already_exists'
                  | 'workflow_changed'
                  | 'workflow_not_published'
                  | 'idempotency_key_reused'
                  | 'approval_already_decided'
                  | 'run_already_terminal'
                  | 'run_not_finished'
                  | 'bulk_action_active'
                  | 'bulk_count_changed'
                  | 'retention_unavailable'
                  | 'feature_disabled'
                  | 'rate_limited'
                  | 'queue_full'
                  | 'range_too_large'
                  | 'compile_failed'
                  | 'compile_upstream_failed'
                  | 'secrets_unavailable'
                  | 'secret_missing'
                  | 'webhook_signature_missing'
                  | 'webhook_signature_invalid'
                  | 'database_unavailable'
                  | 'database_busy'
                  | 'draining'
                  | 'internal_error';
                details?: {
                  code: string;
                  message: string;
                  path: string;
                }[];
                message: string;
              };
            };
          };
        };
        /** @description Default Response */
        404: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              error: {
                /** @enum {string} */
                code:
                  | 'unauthorized'
                  | 'forbidden'
                  | 'webhook_secret_missing'
                  | 'webhook_secret_invalid'
                  | 'not_found'
                  | 'invalid_request'
                  | 'payload_too_large'
                  | 'unsupported_media_type'
                  | 'invalid_trigger_type'
                  | 'missing_trigger_config'
                  | 'unknown_trigger_config'
                  | 'invalid_cron'
                  | 'dangling_entry'
                  | 'duplicate_node_id'
                  | 'invalid_node_type'
                  | 'missing_required_param'
                  | 'unknown_param'
                  | 'invalid_param_type'
                  | 'invalid_enum_value'
                  | 'invalid_output_schema'
                  | 'invalid_edge'
                  | 'dangling_reference'
                  | 'invalid_template'
                  | 'invalid_secret_ref'
                  | 'invalid_usage'
                  | 'invalid_input_schema'
                  | 'workflow_already_exists'
                  | 'workflow_changed'
                  | 'workflow_not_published'
                  | 'idempotency_key_reused'
                  | 'approval_already_decided'
                  | 'run_already_terminal'
                  | 'run_not_finished'
                  | 'bulk_action_active'
                  | 'bulk_count_changed'
                  | 'retention_unavailable'
                  | 'feature_disabled'
                  | 'rate_limited'
                  | 'queue_full'
                  | 'range_too_large'
                  | 'compile_failed'
                  | 'compile_upstream_failed'
                  | 'secrets_unavailable'
                  | 'secret_missing'
                  | 'webhook_signature_missing'
                  | 'webhook_signature_invalid'
                  | 'database_unavailable'
                  | 'database_busy'
                  | 'draining'
                  | 'internal_error';
                details?: {
                  code: string;
                  message: string;
                  path: string;
                }[];
                message: string;
              };
            };
          };
        };
        /** @description Default Response */
        409: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              error: {
                /** @enum {string} */
                code:
                  | 'unauthorized'
                  | 'forbidden'
                  | 'webhook_secret_missing'
                  | 'webhook_secret_invalid'
                  | 'not_found'
                  | 'invalid_request'
                  | 'payload_too_large'
                  | 'unsupported_media_type'
                  | 'invalid_trigger_type'
                  | 'missing_trigger_config'
                  | 'unknown_trigger_config'
                  | 'invalid_cron'
                  | 'dangling_entry'
                  | 'duplicate_node_id'
                  | 'invalid_node_type'
                  | 'missing_required_param'
                  | 'unknown_param'
                  | 'invalid_param_type'
                  | 'invalid_enum_value'
                  | 'invalid_output_schema'
                  | 'invalid_edge'
                  | 'dangling_reference'
                  | 'invalid_template'
                  | 'invalid_secret_ref'
                  | 'invalid_usage'
                  | 'invalid_input_schema'
                  | 'workflow_already_exists'
                  | 'workflow_changed'
                  | 'workflow_not_published'
                  | 'idempotency_key_reused'
                  | 'approval_already_decided'
                  | 'run_already_terminal'
                  | 'run_not_finished'
                  | 'bulk_action_active'
                  | 'bulk_count_changed'
                  | 'retention_unavailable'
                  | 'feature_disabled'
                  | 'rate_limited'
                  | 'queue_full'
                  | 'range_too_large'
                  | 'compile_failed'
                  | 'compile_upstream_failed'
                  | 'secrets_unavailable'
                  | 'secret_missing'
                  | 'webhook_signature_missing'
                  | 'webhook_signature_invalid'
                  | 'database_unavailable'
                  | 'database_busy'
                  | 'draining'
                  | 'internal_error';
                details?: {
                  code: string;
                  message: string;
                  path: string;
                }[];
                message: string;
              };
            };
          };
        };
        /** @description Default Response */
        415: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              error: {
                /** @enum {string} */
                code:
                  | 'unauthorized'
                  | 'forbidden'
                  | 'webhook_secret_missing'
                  | 'webhook_secret_invalid'
                  | 'not_found'
                  | 'invalid_request'
                  | 'payload_too_large'
                  | 'unsupported_media_type'
                  | 'invalid_trigger_type'
                  | 'missing_trigger_config'
                  | 'unknown_trigger_config'
                  | 'invalid_cron'
                  | 'dangling_entry'
                  | 'duplicate_node_id'
                  | 'invalid_node_type'
                  | 'missing_required_param'
                  | 'unknown_param'
                  | 'invalid_param_type'
                  | 'invalid_enum_value'
                  | 'invalid_output_schema'
                  | 'invalid_edge'
                  | 'dangling_reference'
                  | 'invalid_template'
                  | 'invalid_secret_ref'
                  | 'invalid_usage'
                  | 'invalid_input_schema'
                  | 'workflow_already_exists'
                  | 'workflow_changed'
                  | 'workflow_not_published'
                  | 'idempotency_key_reused'
                  | 'approval_already_decided'
                  | 'run_already_terminal'
                  | 'run_not_finished'
                  | 'bulk_action_active'
                  | 'bulk_count_changed'
                  | 'retention_unavailable'
                  | 'feature_disabled'
                  | 'rate_limited'
                  | 'queue_full'
                  | 'range_too_large'
                  | 'compile_failed'
                  | 'compile_upstream_failed'
                  | 'secrets_unavailable'
                  | 'secret_missing'
                  | 'webhook_signature_missing'
                  | 'webhook_signature_invalid'
                  | 'database_unavailable'
                  | 'database_busy'
                  | 'draining'
                  | 'internal_error';
                details?: {
                  code: string;
                  message: string;
                  path: string;
                }[];
                message: string;
              };
            };
          };
        };
        /** @description Default Response */
        500: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              error: {
                /** @enum {string} */
                code:
                  | 'unauthorized'
                  | 'forbidden'
                  | 'webhook_secret_missing'
                  | 'webhook_secret_invalid'
                  | 'not_found'
                  | 'invalid_request'
                  | 'payload_too_large'
                  | 'unsupported_media_type'
                  | 'invalid_trigger_type'
                  | 'missing_trigger_config'
                  | 'unknown_trigger_config'
                  | 'invalid_cron'
                  | 'dangling_entry'
                  | 'duplicate_node_id'
                  | 'invalid_node_type'
                  | 'missing_required_param'
                  | 'unknown_param'
                  | 'invalid_param_type'
                  | 'invalid_enum_value'
                  | 'invalid_output_schema'
                  | 'invalid_edge'
                  | 'dangling_reference'
                  | 'invalid_template'
                  | 'invalid_secret_ref'
                  | 'invalid_usage'
                  | 'invalid_input_schema'
                  | 'workflow_already_exists'
                  | 'workflow_changed'
                  | 'workflow_not_published'
                  | 'idempotency_key_reused'
                  | 'approval_already_decided'
                  | 'run_already_terminal'
                  | 'run_not_finished'
                  | 'bulk_action_active'
                  | 'bulk_count_changed'
                  | 'retention_unavailable'
                  | 'feature_disabled'
                  | 'rate_limited'
                  | 'queue_full'
                  | 'range_too_large'
                  | 'compile_failed'
                  | 'compile_upstream_failed'
                  | 'secrets_unavailable'
                  | 'secret_missing'
                  | 'webhook_signature_missing'
                  | 'webhook_signature_invalid'
                  | 'database_unavailable'
                  | 'database_busy'
                  | 'draining'
                  | 'internal_error';
                details?: {
                  code: string;
                  message: string;
                  path: string;
                }[];
                message: string;
              };
            };
          };
        };
        /** @description Default Response */
        503: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              error: {
                /** @enum {string} */
                code:
                  | 'unauthorized'
                  | 'forbidden'
                  | 'webhook_secret_missing'
                  | 'webhook_secret_invalid'
                  | 'not_found'
                  | 'invalid_request'
                  | 'payload_too_large'
                  | 'unsupported_media_type'
                  | 'invalid_trigger_type'
                  | 'missing_trigger_config'
                  | 'unknown_trigger_config'
                  | 'invalid_cron'
                  | 'dangling_entry'
                  | 'duplicate_node_id'
                  | 'invalid_node_type'
                  | 'missing_required_param'
                  | 'unknown_param'
                  | 'invalid_param_type'
                  | 'invalid_enum_value'
                  | 'invalid_output_schema'
                  | 'invalid_edge'
                  | 'dangling_reference'
                  | 'invalid_template'
                  | 'invalid_secret_ref'
                  | 'invalid_usage'
                  | 'invalid_input_schema'
                  | 'workflow_already_exists'
                  | 'workflow_changed'
                  | 'workflow_not_published'
                  | 'idempotency_key_reused'
                  | 'approval_already_decided'
                  | 'run_already_terminal'
                  | 'run_not_finished'
                  | 'bulk_action_active'
                  | 'bulk_count_changed'
                  | 'retention_unavailable'
                  | 'feature_disabled'
                  | 'rate_limited'
                  | 'queue_full'
                  | 'range_too_large'
                  | 'compile_failed'
                  | 'compile_upstream_failed'
                  | 'secrets_unavailable'
                  | 'secret_missing'
                  | 'webhook_signature_missing'
                  | 'webhook_signature_invalid'
                  | 'database_unavailable'
                  | 'database_busy'
                  | 'draining'
                  | 'internal_error';
                details?: {
                  code: string;
                  message: string;
                  path: string;
                }[];
                message: string;
              };
            };
          };
        };
      };
    };
    delete?: never;
    options?: never;
    head?: never;
    patch?: never;
    trace?: never;
  };
  '/runs/{runId}/erase': {
    parameters: {
      query?: never;
      header?: never;
      path?: never;
      cookie?: never;
    };
    get?: never;
    put?: never;
    /** @description Deletes one finished run now, with its steps (prompts and model replies included) and approvals, whatever the retention. A live run is 409; one in use is 503 with Retry-After. Cannot be undone. */
    post: {
      parameters: {
        query?: never;
        header?: never;
        path: {
          runId: string;
        };
        cookie?: never;
      };
      requestBody: {
        content: {
          'application/json': {
            /**
             * @description Must be true: the run and its data are gone for good
             * @enum {boolean}
             */
            confirm: true;
          };
        };
      };
      responses: {
        /** @description Default Response */
        200: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              /** @enum {boolean} */
              erased: true;
              run_id: string;
            };
          };
        };
        /** @description Default Response */
        400: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              error: {
                /** @enum {string} */
                code:
                  | 'unauthorized'
                  | 'forbidden'
                  | 'webhook_secret_missing'
                  | 'webhook_secret_invalid'
                  | 'not_found'
                  | 'invalid_request'
                  | 'payload_too_large'
                  | 'unsupported_media_type'
                  | 'invalid_trigger_type'
                  | 'missing_trigger_config'
                  | 'unknown_trigger_config'
                  | 'invalid_cron'
                  | 'dangling_entry'
                  | 'duplicate_node_id'
                  | 'invalid_node_type'
                  | 'missing_required_param'
                  | 'unknown_param'
                  | 'invalid_param_type'
                  | 'invalid_enum_value'
                  | 'invalid_output_schema'
                  | 'invalid_edge'
                  | 'dangling_reference'
                  | 'invalid_template'
                  | 'invalid_secret_ref'
                  | 'invalid_usage'
                  | 'invalid_input_schema'
                  | 'workflow_already_exists'
                  | 'workflow_changed'
                  | 'workflow_not_published'
                  | 'idempotency_key_reused'
                  | 'approval_already_decided'
                  | 'run_already_terminal'
                  | 'run_not_finished'
                  | 'bulk_action_active'
                  | 'bulk_count_changed'
                  | 'retention_unavailable'
                  | 'feature_disabled'
                  | 'rate_limited'
                  | 'queue_full'
                  | 'range_too_large'
                  | 'compile_failed'
                  | 'compile_upstream_failed'
                  | 'secrets_unavailable'
                  | 'secret_missing'
                  | 'webhook_signature_missing'
                  | 'webhook_signature_invalid'
                  | 'database_unavailable'
                  | 'database_busy'
                  | 'draining'
                  | 'internal_error';
                details?: {
                  code: string;
                  message: string;
                  path: string;
                }[];
                message: string;
              };
            };
          };
        };
        /** @description Default Response */
        401: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              error: {
                /** @enum {string} */
                code:
                  | 'unauthorized'
                  | 'forbidden'
                  | 'webhook_secret_missing'
                  | 'webhook_secret_invalid'
                  | 'not_found'
                  | 'invalid_request'
                  | 'payload_too_large'
                  | 'unsupported_media_type'
                  | 'invalid_trigger_type'
                  | 'missing_trigger_config'
                  | 'unknown_trigger_config'
                  | 'invalid_cron'
                  | 'dangling_entry'
                  | 'duplicate_node_id'
                  | 'invalid_node_type'
                  | 'missing_required_param'
                  | 'unknown_param'
                  | 'invalid_param_type'
                  | 'invalid_enum_value'
                  | 'invalid_output_schema'
                  | 'invalid_edge'
                  | 'dangling_reference'
                  | 'invalid_template'
                  | 'invalid_secret_ref'
                  | 'invalid_usage'
                  | 'invalid_input_schema'
                  | 'workflow_already_exists'
                  | 'workflow_changed'
                  | 'workflow_not_published'
                  | 'idempotency_key_reused'
                  | 'approval_already_decided'
                  | 'run_already_terminal'
                  | 'run_not_finished'
                  | 'bulk_action_active'
                  | 'bulk_count_changed'
                  | 'retention_unavailable'
                  | 'feature_disabled'
                  | 'rate_limited'
                  | 'queue_full'
                  | 'range_too_large'
                  | 'compile_failed'
                  | 'compile_upstream_failed'
                  | 'secrets_unavailable'
                  | 'secret_missing'
                  | 'webhook_signature_missing'
                  | 'webhook_signature_invalid'
                  | 'database_unavailable'
                  | 'database_busy'
                  | 'draining'
                  | 'internal_error';
                details?: {
                  code: string;
                  message: string;
                  path: string;
                }[];
                message: string;
              };
            };
          };
        };
        /** @description Default Response */
        403: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              error: {
                /** @enum {string} */
                code:
                  | 'unauthorized'
                  | 'forbidden'
                  | 'webhook_secret_missing'
                  | 'webhook_secret_invalid'
                  | 'not_found'
                  | 'invalid_request'
                  | 'payload_too_large'
                  | 'unsupported_media_type'
                  | 'invalid_trigger_type'
                  | 'missing_trigger_config'
                  | 'unknown_trigger_config'
                  | 'invalid_cron'
                  | 'dangling_entry'
                  | 'duplicate_node_id'
                  | 'invalid_node_type'
                  | 'missing_required_param'
                  | 'unknown_param'
                  | 'invalid_param_type'
                  | 'invalid_enum_value'
                  | 'invalid_output_schema'
                  | 'invalid_edge'
                  | 'dangling_reference'
                  | 'invalid_template'
                  | 'invalid_secret_ref'
                  | 'invalid_usage'
                  | 'invalid_input_schema'
                  | 'workflow_already_exists'
                  | 'workflow_changed'
                  | 'workflow_not_published'
                  | 'idempotency_key_reused'
                  | 'approval_already_decided'
                  | 'run_already_terminal'
                  | 'run_not_finished'
                  | 'bulk_action_active'
                  | 'bulk_count_changed'
                  | 'retention_unavailable'
                  | 'feature_disabled'
                  | 'rate_limited'
                  | 'queue_full'
                  | 'range_too_large'
                  | 'compile_failed'
                  | 'compile_upstream_failed'
                  | 'secrets_unavailable'
                  | 'secret_missing'
                  | 'webhook_signature_missing'
                  | 'webhook_signature_invalid'
                  | 'database_unavailable'
                  | 'database_busy'
                  | 'draining'
                  | 'internal_error';
                details?: {
                  code: string;
                  message: string;
                  path: string;
                }[];
                message: string;
              };
            };
          };
        };
        /** @description Default Response */
        404: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              error: {
                /** @enum {string} */
                code:
                  | 'unauthorized'
                  | 'forbidden'
                  | 'webhook_secret_missing'
                  | 'webhook_secret_invalid'
                  | 'not_found'
                  | 'invalid_request'
                  | 'payload_too_large'
                  | 'unsupported_media_type'
                  | 'invalid_trigger_type'
                  | 'missing_trigger_config'
                  | 'unknown_trigger_config'
                  | 'invalid_cron'
                  | 'dangling_entry'
                  | 'duplicate_node_id'
                  | 'invalid_node_type'
                  | 'missing_required_param'
                  | 'unknown_param'
                  | 'invalid_param_type'
                  | 'invalid_enum_value'
                  | 'invalid_output_schema'
                  | 'invalid_edge'
                  | 'dangling_reference'
                  | 'invalid_template'
                  | 'invalid_secret_ref'
                  | 'invalid_usage'
                  | 'invalid_input_schema'
                  | 'workflow_already_exists'
                  | 'workflow_changed'
                  | 'workflow_not_published'
                  | 'idempotency_key_reused'
                  | 'approval_already_decided'
                  | 'run_already_terminal'
                  | 'run_not_finished'
                  | 'bulk_action_active'
                  | 'bulk_count_changed'
                  | 'retention_unavailable'
                  | 'feature_disabled'
                  | 'rate_limited'
                  | 'queue_full'
                  | 'range_too_large'
                  | 'compile_failed'
                  | 'compile_upstream_failed'
                  | 'secrets_unavailable'
                  | 'secret_missing'
                  | 'webhook_signature_missing'
                  | 'webhook_signature_invalid'
                  | 'database_unavailable'
                  | 'database_busy'
                  | 'draining'
                  | 'internal_error';
                details?: {
                  code: string;
                  message: string;
                  path: string;
                }[];
                message: string;
              };
            };
          };
        };
        /** @description Default Response */
        409: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              error: {
                /** @enum {string} */
                code:
                  | 'unauthorized'
                  | 'forbidden'
                  | 'webhook_secret_missing'
                  | 'webhook_secret_invalid'
                  | 'not_found'
                  | 'invalid_request'
                  | 'payload_too_large'
                  | 'unsupported_media_type'
                  | 'invalid_trigger_type'
                  | 'missing_trigger_config'
                  | 'unknown_trigger_config'
                  | 'invalid_cron'
                  | 'dangling_entry'
                  | 'duplicate_node_id'
                  | 'invalid_node_type'
                  | 'missing_required_param'
                  | 'unknown_param'
                  | 'invalid_param_type'
                  | 'invalid_enum_value'
                  | 'invalid_output_schema'
                  | 'invalid_edge'
                  | 'dangling_reference'
                  | 'invalid_template'
                  | 'invalid_secret_ref'
                  | 'invalid_usage'
                  | 'invalid_input_schema'
                  | 'workflow_already_exists'
                  | 'workflow_changed'
                  | 'workflow_not_published'
                  | 'idempotency_key_reused'
                  | 'approval_already_decided'
                  | 'run_already_terminal'
                  | 'run_not_finished'
                  | 'bulk_action_active'
                  | 'bulk_count_changed'
                  | 'retention_unavailable'
                  | 'feature_disabled'
                  | 'rate_limited'
                  | 'queue_full'
                  | 'range_too_large'
                  | 'compile_failed'
                  | 'compile_upstream_failed'
                  | 'secrets_unavailable'
                  | 'secret_missing'
                  | 'webhook_signature_missing'
                  | 'webhook_signature_invalid'
                  | 'database_unavailable'
                  | 'database_busy'
                  | 'draining'
                  | 'internal_error';
                details?: {
                  code: string;
                  message: string;
                  path: string;
                }[];
                message: string;
              };
            };
          };
        };
        /** @description Default Response */
        413: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              error: {
                /** @enum {string} */
                code:
                  | 'unauthorized'
                  | 'forbidden'
                  | 'webhook_secret_missing'
                  | 'webhook_secret_invalid'
                  | 'not_found'
                  | 'invalid_request'
                  | 'payload_too_large'
                  | 'unsupported_media_type'
                  | 'invalid_trigger_type'
                  | 'missing_trigger_config'
                  | 'unknown_trigger_config'
                  | 'invalid_cron'
                  | 'dangling_entry'
                  | 'duplicate_node_id'
                  | 'invalid_node_type'
                  | 'missing_required_param'
                  | 'unknown_param'
                  | 'invalid_param_type'
                  | 'invalid_enum_value'
                  | 'invalid_output_schema'
                  | 'invalid_edge'
                  | 'dangling_reference'
                  | 'invalid_template'
                  | 'invalid_secret_ref'
                  | 'invalid_usage'
                  | 'invalid_input_schema'
                  | 'workflow_already_exists'
                  | 'workflow_changed'
                  | 'workflow_not_published'
                  | 'idempotency_key_reused'
                  | 'approval_already_decided'
                  | 'run_already_terminal'
                  | 'run_not_finished'
                  | 'bulk_action_active'
                  | 'bulk_count_changed'
                  | 'retention_unavailable'
                  | 'feature_disabled'
                  | 'rate_limited'
                  | 'queue_full'
                  | 'range_too_large'
                  | 'compile_failed'
                  | 'compile_upstream_failed'
                  | 'secrets_unavailable'
                  | 'secret_missing'
                  | 'webhook_signature_missing'
                  | 'webhook_signature_invalid'
                  | 'database_unavailable'
                  | 'database_busy'
                  | 'draining'
                  | 'internal_error';
                details?: {
                  code: string;
                  message: string;
                  path: string;
                }[];
                message: string;
              };
            };
          };
        };
        /** @description Default Response */
        415: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              error: {
                /** @enum {string} */
                code:
                  | 'unauthorized'
                  | 'forbidden'
                  | 'webhook_secret_missing'
                  | 'webhook_secret_invalid'
                  | 'not_found'
                  | 'invalid_request'
                  | 'payload_too_large'
                  | 'unsupported_media_type'
                  | 'invalid_trigger_type'
                  | 'missing_trigger_config'
                  | 'unknown_trigger_config'
                  | 'invalid_cron'
                  | 'dangling_entry'
                  | 'duplicate_node_id'
                  | 'invalid_node_type'
                  | 'missing_required_param'
                  | 'unknown_param'
                  | 'invalid_param_type'
                  | 'invalid_enum_value'
                  | 'invalid_output_schema'
                  | 'invalid_edge'
                  | 'dangling_reference'
                  | 'invalid_template'
                  | 'invalid_secret_ref'
                  | 'invalid_usage'
                  | 'invalid_input_schema'
                  | 'workflow_already_exists'
                  | 'workflow_changed'
                  | 'workflow_not_published'
                  | 'idempotency_key_reused'
                  | 'approval_already_decided'
                  | 'run_already_terminal'
                  | 'run_not_finished'
                  | 'bulk_action_active'
                  | 'bulk_count_changed'
                  | 'retention_unavailable'
                  | 'feature_disabled'
                  | 'rate_limited'
                  | 'queue_full'
                  | 'range_too_large'
                  | 'compile_failed'
                  | 'compile_upstream_failed'
                  | 'secrets_unavailable'
                  | 'secret_missing'
                  | 'webhook_signature_missing'
                  | 'webhook_signature_invalid'
                  | 'database_unavailable'
                  | 'database_busy'
                  | 'draining'
                  | 'internal_error';
                details?: {
                  code: string;
                  message: string;
                  path: string;
                }[];
                message: string;
              };
            };
          };
        };
        /** @description Default Response */
        429: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              error: {
                /** @enum {string} */
                code:
                  | 'unauthorized'
                  | 'forbidden'
                  | 'webhook_secret_missing'
                  | 'webhook_secret_invalid'
                  | 'not_found'
                  | 'invalid_request'
                  | 'payload_too_large'
                  | 'unsupported_media_type'
                  | 'invalid_trigger_type'
                  | 'missing_trigger_config'
                  | 'unknown_trigger_config'
                  | 'invalid_cron'
                  | 'dangling_entry'
                  | 'duplicate_node_id'
                  | 'invalid_node_type'
                  | 'missing_required_param'
                  | 'unknown_param'
                  | 'invalid_param_type'
                  | 'invalid_enum_value'
                  | 'invalid_output_schema'
                  | 'invalid_edge'
                  | 'dangling_reference'
                  | 'invalid_template'
                  | 'invalid_secret_ref'
                  | 'invalid_usage'
                  | 'invalid_input_schema'
                  | 'workflow_already_exists'
                  | 'workflow_changed'
                  | 'workflow_not_published'
                  | 'idempotency_key_reused'
                  | 'approval_already_decided'
                  | 'run_already_terminal'
                  | 'run_not_finished'
                  | 'bulk_action_active'
                  | 'bulk_count_changed'
                  | 'retention_unavailable'
                  | 'feature_disabled'
                  | 'rate_limited'
                  | 'queue_full'
                  | 'range_too_large'
                  | 'compile_failed'
                  | 'compile_upstream_failed'
                  | 'secrets_unavailable'
                  | 'secret_missing'
                  | 'webhook_signature_missing'
                  | 'webhook_signature_invalid'
                  | 'database_unavailable'
                  | 'database_busy'
                  | 'draining'
                  | 'internal_error';
                details?: {
                  code: string;
                  message: string;
                  path: string;
                }[];
                message: string;
              };
            };
          };
        };
        /** @description Default Response */
        500: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              error: {
                /** @enum {string} */
                code:
                  | 'unauthorized'
                  | 'forbidden'
                  | 'webhook_secret_missing'
                  | 'webhook_secret_invalid'
                  | 'not_found'
                  | 'invalid_request'
                  | 'payload_too_large'
                  | 'unsupported_media_type'
                  | 'invalid_trigger_type'
                  | 'missing_trigger_config'
                  | 'unknown_trigger_config'
                  | 'invalid_cron'
                  | 'dangling_entry'
                  | 'duplicate_node_id'
                  | 'invalid_node_type'
                  | 'missing_required_param'
                  | 'unknown_param'
                  | 'invalid_param_type'
                  | 'invalid_enum_value'
                  | 'invalid_output_schema'
                  | 'invalid_edge'
                  | 'dangling_reference'
                  | 'invalid_template'
                  | 'invalid_secret_ref'
                  | 'invalid_usage'
                  | 'invalid_input_schema'
                  | 'workflow_already_exists'
                  | 'workflow_changed'
                  | 'workflow_not_published'
                  | 'idempotency_key_reused'
                  | 'approval_already_decided'
                  | 'run_already_terminal'
                  | 'run_not_finished'
                  | 'bulk_action_active'
                  | 'bulk_count_changed'
                  | 'retention_unavailable'
                  | 'feature_disabled'
                  | 'rate_limited'
                  | 'queue_full'
                  | 'range_too_large'
                  | 'compile_failed'
                  | 'compile_upstream_failed'
                  | 'secrets_unavailable'
                  | 'secret_missing'
                  | 'webhook_signature_missing'
                  | 'webhook_signature_invalid'
                  | 'database_unavailable'
                  | 'database_busy'
                  | 'draining'
                  | 'internal_error';
                details?: {
                  code: string;
                  message: string;
                  path: string;
                }[];
                message: string;
              };
            };
          };
        };
        /** @description Default Response */
        503: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              error: {
                /** @enum {string} */
                code:
                  | 'unauthorized'
                  | 'forbidden'
                  | 'webhook_secret_missing'
                  | 'webhook_secret_invalid'
                  | 'not_found'
                  | 'invalid_request'
                  | 'payload_too_large'
                  | 'unsupported_media_type'
                  | 'invalid_trigger_type'
                  | 'missing_trigger_config'
                  | 'unknown_trigger_config'
                  | 'invalid_cron'
                  | 'dangling_entry'
                  | 'duplicate_node_id'
                  | 'invalid_node_type'
                  | 'missing_required_param'
                  | 'unknown_param'
                  | 'invalid_param_type'
                  | 'invalid_enum_value'
                  | 'invalid_output_schema'
                  | 'invalid_edge'
                  | 'dangling_reference'
                  | 'invalid_template'
                  | 'invalid_secret_ref'
                  | 'invalid_usage'
                  | 'invalid_input_schema'
                  | 'workflow_already_exists'
                  | 'workflow_changed'
                  | 'workflow_not_published'
                  | 'idempotency_key_reused'
                  | 'approval_already_decided'
                  | 'run_already_terminal'
                  | 'run_not_finished'
                  | 'bulk_action_active'
                  | 'bulk_count_changed'
                  | 'retention_unavailable'
                  | 'feature_disabled'
                  | 'rate_limited'
                  | 'queue_full'
                  | 'range_too_large'
                  | 'compile_failed'
                  | 'compile_upstream_failed'
                  | 'secrets_unavailable'
                  | 'secret_missing'
                  | 'webhook_signature_missing'
                  | 'webhook_signature_invalid'
                  | 'database_unavailable'
                  | 'database_busy'
                  | 'draining'
                  | 'internal_error';
                details?: {
                  code: string;
                  message: string;
                  path: string;
                }[];
                message: string;
              };
            };
          };
        };
      };
    };
    delete?: never;
    options?: never;
    head?: never;
    patch?: never;
    trace?: never;
  };
  '/runs/{runId}/rerun': {
    parameters: {
      query?: never;
      header?: never;
      path?: never;
      cookie?: never;
    };
    get?: never;
    put?: never;
    /** @description Starts a finished run again as a new run with its own id: new step keys, fresh approvals, and the original never reopens. Input is reused unless `input` is given; `version` is the original run's (default) or the current one. Side effects the original made may happen again. */
    post: {
      parameters: {
        query?: never;
        header?: never;
        path: {
          runId: string;
        };
        cookie?: never;
      };
      requestBody: {
        content: {
          'application/json': {
            /** @enum {boolean} */
            confirm: true;
            input?: {
              [key: string]: unknown;
            };
            /**
             * @default original
             * @enum {string}
             */
            version?: 'original' | 'current';
          };
        };
      };
      responses: {
        /** @description Default Response */
        202: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              rerun_of: string;
              run_id: string;
              /** @enum {string} */
              status: 'queued';
              workflow_version: number;
            };
          };
        };
        /** @description Default Response */
        400: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              error: {
                /** @enum {string} */
                code:
                  | 'unauthorized'
                  | 'forbidden'
                  | 'webhook_secret_missing'
                  | 'webhook_secret_invalid'
                  | 'not_found'
                  | 'invalid_request'
                  | 'payload_too_large'
                  | 'unsupported_media_type'
                  | 'invalid_trigger_type'
                  | 'missing_trigger_config'
                  | 'unknown_trigger_config'
                  | 'invalid_cron'
                  | 'dangling_entry'
                  | 'duplicate_node_id'
                  | 'invalid_node_type'
                  | 'missing_required_param'
                  | 'unknown_param'
                  | 'invalid_param_type'
                  | 'invalid_enum_value'
                  | 'invalid_output_schema'
                  | 'invalid_edge'
                  | 'dangling_reference'
                  | 'invalid_template'
                  | 'invalid_secret_ref'
                  | 'invalid_usage'
                  | 'invalid_input_schema'
                  | 'workflow_already_exists'
                  | 'workflow_changed'
                  | 'workflow_not_published'
                  | 'idempotency_key_reused'
                  | 'approval_already_decided'
                  | 'run_already_terminal'
                  | 'run_not_finished'
                  | 'bulk_action_active'
                  | 'bulk_count_changed'
                  | 'retention_unavailable'
                  | 'feature_disabled'
                  | 'rate_limited'
                  | 'queue_full'
                  | 'range_too_large'
                  | 'compile_failed'
                  | 'compile_upstream_failed'
                  | 'secrets_unavailable'
                  | 'secret_missing'
                  | 'webhook_signature_missing'
                  | 'webhook_signature_invalid'
                  | 'database_unavailable'
                  | 'database_busy'
                  | 'draining'
                  | 'internal_error';
                details?: {
                  code: string;
                  message: string;
                  path: string;
                }[];
                message: string;
              };
            };
          };
        };
        /** @description Default Response */
        401: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              error: {
                /** @enum {string} */
                code:
                  | 'unauthorized'
                  | 'forbidden'
                  | 'webhook_secret_missing'
                  | 'webhook_secret_invalid'
                  | 'not_found'
                  | 'invalid_request'
                  | 'payload_too_large'
                  | 'unsupported_media_type'
                  | 'invalid_trigger_type'
                  | 'missing_trigger_config'
                  | 'unknown_trigger_config'
                  | 'invalid_cron'
                  | 'dangling_entry'
                  | 'duplicate_node_id'
                  | 'invalid_node_type'
                  | 'missing_required_param'
                  | 'unknown_param'
                  | 'invalid_param_type'
                  | 'invalid_enum_value'
                  | 'invalid_output_schema'
                  | 'invalid_edge'
                  | 'dangling_reference'
                  | 'invalid_template'
                  | 'invalid_secret_ref'
                  | 'invalid_usage'
                  | 'invalid_input_schema'
                  | 'workflow_already_exists'
                  | 'workflow_changed'
                  | 'workflow_not_published'
                  | 'idempotency_key_reused'
                  | 'approval_already_decided'
                  | 'run_already_terminal'
                  | 'run_not_finished'
                  | 'bulk_action_active'
                  | 'bulk_count_changed'
                  | 'retention_unavailable'
                  | 'feature_disabled'
                  | 'rate_limited'
                  | 'queue_full'
                  | 'range_too_large'
                  | 'compile_failed'
                  | 'compile_upstream_failed'
                  | 'secrets_unavailable'
                  | 'secret_missing'
                  | 'webhook_signature_missing'
                  | 'webhook_signature_invalid'
                  | 'database_unavailable'
                  | 'database_busy'
                  | 'draining'
                  | 'internal_error';
                details?: {
                  code: string;
                  message: string;
                  path: string;
                }[];
                message: string;
              };
            };
          };
        };
        /** @description Default Response */
        403: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              error: {
                /** @enum {string} */
                code:
                  | 'unauthorized'
                  | 'forbidden'
                  | 'webhook_secret_missing'
                  | 'webhook_secret_invalid'
                  | 'not_found'
                  | 'invalid_request'
                  | 'payload_too_large'
                  | 'unsupported_media_type'
                  | 'invalid_trigger_type'
                  | 'missing_trigger_config'
                  | 'unknown_trigger_config'
                  | 'invalid_cron'
                  | 'dangling_entry'
                  | 'duplicate_node_id'
                  | 'invalid_node_type'
                  | 'missing_required_param'
                  | 'unknown_param'
                  | 'invalid_param_type'
                  | 'invalid_enum_value'
                  | 'invalid_output_schema'
                  | 'invalid_edge'
                  | 'dangling_reference'
                  | 'invalid_template'
                  | 'invalid_secret_ref'
                  | 'invalid_usage'
                  | 'invalid_input_schema'
                  | 'workflow_already_exists'
                  | 'workflow_changed'
                  | 'workflow_not_published'
                  | 'idempotency_key_reused'
                  | 'approval_already_decided'
                  | 'run_already_terminal'
                  | 'run_not_finished'
                  | 'bulk_action_active'
                  | 'bulk_count_changed'
                  | 'retention_unavailable'
                  | 'feature_disabled'
                  | 'rate_limited'
                  | 'queue_full'
                  | 'range_too_large'
                  | 'compile_failed'
                  | 'compile_upstream_failed'
                  | 'secrets_unavailable'
                  | 'secret_missing'
                  | 'webhook_signature_missing'
                  | 'webhook_signature_invalid'
                  | 'database_unavailable'
                  | 'database_busy'
                  | 'draining'
                  | 'internal_error';
                details?: {
                  code: string;
                  message: string;
                  path: string;
                }[];
                message: string;
              };
            };
          };
        };
        /** @description Default Response */
        404: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              error: {
                /** @enum {string} */
                code:
                  | 'unauthorized'
                  | 'forbidden'
                  | 'webhook_secret_missing'
                  | 'webhook_secret_invalid'
                  | 'not_found'
                  | 'invalid_request'
                  | 'payload_too_large'
                  | 'unsupported_media_type'
                  | 'invalid_trigger_type'
                  | 'missing_trigger_config'
                  | 'unknown_trigger_config'
                  | 'invalid_cron'
                  | 'dangling_entry'
                  | 'duplicate_node_id'
                  | 'invalid_node_type'
                  | 'missing_required_param'
                  | 'unknown_param'
                  | 'invalid_param_type'
                  | 'invalid_enum_value'
                  | 'invalid_output_schema'
                  | 'invalid_edge'
                  | 'dangling_reference'
                  | 'invalid_template'
                  | 'invalid_secret_ref'
                  | 'invalid_usage'
                  | 'invalid_input_schema'
                  | 'workflow_already_exists'
                  | 'workflow_changed'
                  | 'workflow_not_published'
                  | 'idempotency_key_reused'
                  | 'approval_already_decided'
                  | 'run_already_terminal'
                  | 'run_not_finished'
                  | 'bulk_action_active'
                  | 'bulk_count_changed'
                  | 'retention_unavailable'
                  | 'feature_disabled'
                  | 'rate_limited'
                  | 'queue_full'
                  | 'range_too_large'
                  | 'compile_failed'
                  | 'compile_upstream_failed'
                  | 'secrets_unavailable'
                  | 'secret_missing'
                  | 'webhook_signature_missing'
                  | 'webhook_signature_invalid'
                  | 'database_unavailable'
                  | 'database_busy'
                  | 'draining'
                  | 'internal_error';
                details?: {
                  code: string;
                  message: string;
                  path: string;
                }[];
                message: string;
              };
            };
          };
        };
        /** @description Default Response */
        409: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              error: {
                /** @enum {string} */
                code:
                  | 'unauthorized'
                  | 'forbidden'
                  | 'webhook_secret_missing'
                  | 'webhook_secret_invalid'
                  | 'not_found'
                  | 'invalid_request'
                  | 'payload_too_large'
                  | 'unsupported_media_type'
                  | 'invalid_trigger_type'
                  | 'missing_trigger_config'
                  | 'unknown_trigger_config'
                  | 'invalid_cron'
                  | 'dangling_entry'
                  | 'duplicate_node_id'
                  | 'invalid_node_type'
                  | 'missing_required_param'
                  | 'unknown_param'
                  | 'invalid_param_type'
                  | 'invalid_enum_value'
                  | 'invalid_output_schema'
                  | 'invalid_edge'
                  | 'dangling_reference'
                  | 'invalid_template'
                  | 'invalid_secret_ref'
                  | 'invalid_usage'
                  | 'invalid_input_schema'
                  | 'workflow_already_exists'
                  | 'workflow_changed'
                  | 'workflow_not_published'
                  | 'idempotency_key_reused'
                  | 'approval_already_decided'
                  | 'run_already_terminal'
                  | 'run_not_finished'
                  | 'bulk_action_active'
                  | 'bulk_count_changed'
                  | 'retention_unavailable'
                  | 'feature_disabled'
                  | 'rate_limited'
                  | 'queue_full'
                  | 'range_too_large'
                  | 'compile_failed'
                  | 'compile_upstream_failed'
                  | 'secrets_unavailable'
                  | 'secret_missing'
                  | 'webhook_signature_missing'
                  | 'webhook_signature_invalid'
                  | 'database_unavailable'
                  | 'database_busy'
                  | 'draining'
                  | 'internal_error';
                details?: {
                  code: string;
                  message: string;
                  path: string;
                }[];
                message: string;
              };
            };
          };
        };
        /** @description Default Response */
        413: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              error: {
                /** @enum {string} */
                code:
                  | 'unauthorized'
                  | 'forbidden'
                  | 'webhook_secret_missing'
                  | 'webhook_secret_invalid'
                  | 'not_found'
                  | 'invalid_request'
                  | 'payload_too_large'
                  | 'unsupported_media_type'
                  | 'invalid_trigger_type'
                  | 'missing_trigger_config'
                  | 'unknown_trigger_config'
                  | 'invalid_cron'
                  | 'dangling_entry'
                  | 'duplicate_node_id'
                  | 'invalid_node_type'
                  | 'missing_required_param'
                  | 'unknown_param'
                  | 'invalid_param_type'
                  | 'invalid_enum_value'
                  | 'invalid_output_schema'
                  | 'invalid_edge'
                  | 'dangling_reference'
                  | 'invalid_template'
                  | 'invalid_secret_ref'
                  | 'invalid_usage'
                  | 'invalid_input_schema'
                  | 'workflow_already_exists'
                  | 'workflow_changed'
                  | 'workflow_not_published'
                  | 'idempotency_key_reused'
                  | 'approval_already_decided'
                  | 'run_already_terminal'
                  | 'run_not_finished'
                  | 'bulk_action_active'
                  | 'bulk_count_changed'
                  | 'retention_unavailable'
                  | 'feature_disabled'
                  | 'rate_limited'
                  | 'queue_full'
                  | 'range_too_large'
                  | 'compile_failed'
                  | 'compile_upstream_failed'
                  | 'secrets_unavailable'
                  | 'secret_missing'
                  | 'webhook_signature_missing'
                  | 'webhook_signature_invalid'
                  | 'database_unavailable'
                  | 'database_busy'
                  | 'draining'
                  | 'internal_error';
                details?: {
                  code: string;
                  message: string;
                  path: string;
                }[];
                message: string;
              };
            };
          };
        };
        /** @description Default Response */
        415: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              error: {
                /** @enum {string} */
                code:
                  | 'unauthorized'
                  | 'forbidden'
                  | 'webhook_secret_missing'
                  | 'webhook_secret_invalid'
                  | 'not_found'
                  | 'invalid_request'
                  | 'payload_too_large'
                  | 'unsupported_media_type'
                  | 'invalid_trigger_type'
                  | 'missing_trigger_config'
                  | 'unknown_trigger_config'
                  | 'invalid_cron'
                  | 'dangling_entry'
                  | 'duplicate_node_id'
                  | 'invalid_node_type'
                  | 'missing_required_param'
                  | 'unknown_param'
                  | 'invalid_param_type'
                  | 'invalid_enum_value'
                  | 'invalid_output_schema'
                  | 'invalid_edge'
                  | 'dangling_reference'
                  | 'invalid_template'
                  | 'invalid_secret_ref'
                  | 'invalid_usage'
                  | 'invalid_input_schema'
                  | 'workflow_already_exists'
                  | 'workflow_changed'
                  | 'workflow_not_published'
                  | 'idempotency_key_reused'
                  | 'approval_already_decided'
                  | 'run_already_terminal'
                  | 'run_not_finished'
                  | 'bulk_action_active'
                  | 'bulk_count_changed'
                  | 'retention_unavailable'
                  | 'feature_disabled'
                  | 'rate_limited'
                  | 'queue_full'
                  | 'range_too_large'
                  | 'compile_failed'
                  | 'compile_upstream_failed'
                  | 'secrets_unavailable'
                  | 'secret_missing'
                  | 'webhook_signature_missing'
                  | 'webhook_signature_invalid'
                  | 'database_unavailable'
                  | 'database_busy'
                  | 'draining'
                  | 'internal_error';
                details?: {
                  code: string;
                  message: string;
                  path: string;
                }[];
                message: string;
              };
            };
          };
        };
        /** @description Default Response */
        422: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              error: {
                /** @enum {string} */
                code:
                  | 'unauthorized'
                  | 'forbidden'
                  | 'webhook_secret_missing'
                  | 'webhook_secret_invalid'
                  | 'not_found'
                  | 'invalid_request'
                  | 'payload_too_large'
                  | 'unsupported_media_type'
                  | 'invalid_trigger_type'
                  | 'missing_trigger_config'
                  | 'unknown_trigger_config'
                  | 'invalid_cron'
                  | 'dangling_entry'
                  | 'duplicate_node_id'
                  | 'invalid_node_type'
                  | 'missing_required_param'
                  | 'unknown_param'
                  | 'invalid_param_type'
                  | 'invalid_enum_value'
                  | 'invalid_output_schema'
                  | 'invalid_edge'
                  | 'dangling_reference'
                  | 'invalid_template'
                  | 'invalid_secret_ref'
                  | 'invalid_usage'
                  | 'invalid_input_schema'
                  | 'workflow_already_exists'
                  | 'workflow_changed'
                  | 'workflow_not_published'
                  | 'idempotency_key_reused'
                  | 'approval_already_decided'
                  | 'run_already_terminal'
                  | 'run_not_finished'
                  | 'bulk_action_active'
                  | 'bulk_count_changed'
                  | 'retention_unavailable'
                  | 'feature_disabled'
                  | 'rate_limited'
                  | 'queue_full'
                  | 'range_too_large'
                  | 'compile_failed'
                  | 'compile_upstream_failed'
                  | 'secrets_unavailable'
                  | 'secret_missing'
                  | 'webhook_signature_missing'
                  | 'webhook_signature_invalid'
                  | 'database_unavailable'
                  | 'database_busy'
                  | 'draining'
                  | 'internal_error';
                details?: {
                  code: string;
                  message: string;
                  path: string;
                }[];
                message: string;
              };
            };
          };
        };
        /** @description Default Response */
        429: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              error: {
                /** @enum {string} */
                code:
                  | 'unauthorized'
                  | 'forbidden'
                  | 'webhook_secret_missing'
                  | 'webhook_secret_invalid'
                  | 'not_found'
                  | 'invalid_request'
                  | 'payload_too_large'
                  | 'unsupported_media_type'
                  | 'invalid_trigger_type'
                  | 'missing_trigger_config'
                  | 'unknown_trigger_config'
                  | 'invalid_cron'
                  | 'dangling_entry'
                  | 'duplicate_node_id'
                  | 'invalid_node_type'
                  | 'missing_required_param'
                  | 'unknown_param'
                  | 'invalid_param_type'
                  | 'invalid_enum_value'
                  | 'invalid_output_schema'
                  | 'invalid_edge'
                  | 'dangling_reference'
                  | 'invalid_template'
                  | 'invalid_secret_ref'
                  | 'invalid_usage'
                  | 'invalid_input_schema'
                  | 'workflow_already_exists'
                  | 'workflow_changed'
                  | 'workflow_not_published'
                  | 'idempotency_key_reused'
                  | 'approval_already_decided'
                  | 'run_already_terminal'
                  | 'run_not_finished'
                  | 'bulk_action_active'
                  | 'bulk_count_changed'
                  | 'retention_unavailable'
                  | 'feature_disabled'
                  | 'rate_limited'
                  | 'queue_full'
                  | 'range_too_large'
                  | 'compile_failed'
                  | 'compile_upstream_failed'
                  | 'secrets_unavailable'
                  | 'secret_missing'
                  | 'webhook_signature_missing'
                  | 'webhook_signature_invalid'
                  | 'database_unavailable'
                  | 'database_busy'
                  | 'draining'
                  | 'internal_error';
                details?: {
                  code: string;
                  message: string;
                  path: string;
                }[];
                message: string;
              };
            };
          };
        };
        /** @description Default Response */
        500: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              error: {
                /** @enum {string} */
                code:
                  | 'unauthorized'
                  | 'forbidden'
                  | 'webhook_secret_missing'
                  | 'webhook_secret_invalid'
                  | 'not_found'
                  | 'invalid_request'
                  | 'payload_too_large'
                  | 'unsupported_media_type'
                  | 'invalid_trigger_type'
                  | 'missing_trigger_config'
                  | 'unknown_trigger_config'
                  | 'invalid_cron'
                  | 'dangling_entry'
                  | 'duplicate_node_id'
                  | 'invalid_node_type'
                  | 'missing_required_param'
                  | 'unknown_param'
                  | 'invalid_param_type'
                  | 'invalid_enum_value'
                  | 'invalid_output_schema'
                  | 'invalid_edge'
                  | 'dangling_reference'
                  | 'invalid_template'
                  | 'invalid_secret_ref'
                  | 'invalid_usage'
                  | 'invalid_input_schema'
                  | 'workflow_already_exists'
                  | 'workflow_changed'
                  | 'workflow_not_published'
                  | 'idempotency_key_reused'
                  | 'approval_already_decided'
                  | 'run_already_terminal'
                  | 'run_not_finished'
                  | 'bulk_action_active'
                  | 'bulk_count_changed'
                  | 'retention_unavailable'
                  | 'feature_disabled'
                  | 'rate_limited'
                  | 'queue_full'
                  | 'range_too_large'
                  | 'compile_failed'
                  | 'compile_upstream_failed'
                  | 'secrets_unavailable'
                  | 'secret_missing'
                  | 'webhook_signature_missing'
                  | 'webhook_signature_invalid'
                  | 'database_unavailable'
                  | 'database_busy'
                  | 'draining'
                  | 'internal_error';
                details?: {
                  code: string;
                  message: string;
                  path: string;
                }[];
                message: string;
              };
            };
          };
        };
        /** @description Default Response */
        503: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              error: {
                /** @enum {string} */
                code:
                  | 'unauthorized'
                  | 'forbidden'
                  | 'webhook_secret_missing'
                  | 'webhook_secret_invalid'
                  | 'not_found'
                  | 'invalid_request'
                  | 'payload_too_large'
                  | 'unsupported_media_type'
                  | 'invalid_trigger_type'
                  | 'missing_trigger_config'
                  | 'unknown_trigger_config'
                  | 'invalid_cron'
                  | 'dangling_entry'
                  | 'duplicate_node_id'
                  | 'invalid_node_type'
                  | 'missing_required_param'
                  | 'unknown_param'
                  | 'invalid_param_type'
                  | 'invalid_enum_value'
                  | 'invalid_output_schema'
                  | 'invalid_edge'
                  | 'dangling_reference'
                  | 'invalid_template'
                  | 'invalid_secret_ref'
                  | 'invalid_usage'
                  | 'invalid_input_schema'
                  | 'workflow_already_exists'
                  | 'workflow_changed'
                  | 'workflow_not_published'
                  | 'idempotency_key_reused'
                  | 'approval_already_decided'
                  | 'run_already_terminal'
                  | 'run_not_finished'
                  | 'bulk_action_active'
                  | 'bulk_count_changed'
                  | 'retention_unavailable'
                  | 'feature_disabled'
                  | 'rate_limited'
                  | 'queue_full'
                  | 'range_too_large'
                  | 'compile_failed'
                  | 'compile_upstream_failed'
                  | 'secrets_unavailable'
                  | 'secret_missing'
                  | 'webhook_signature_missing'
                  | 'webhook_signature_invalid'
                  | 'database_unavailable'
                  | 'database_busy'
                  | 'draining'
                  | 'internal_error';
                details?: {
                  code: string;
                  message: string;
                  path: string;
                }[];
                message: string;
              };
            };
          };
        };
      };
    };
    delete?: never;
    options?: never;
    head?: never;
    patch?: never;
    trace?: never;
  };
  '/runs/{runId}/steps/{stepSeq}': {
    parameters: {
      query?: never;
      header?: never;
      path?: never;
      cookie?: never;
    };
    get: {
      parameters: {
        query?: never;
        header?: never;
        path: {
          runId: string;
          stepSeq: string;
        };
        cookie?: never;
      };
      requestBody?: never;
      responses: {
        /** @description Default Response */
        200: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              approval_id: string | null;
              attempt: number;
              attempts: (
                | {
                    call: 1 | 2;
                    finish_reason: string;
                    /** @enum {string} */
                    kind: 'ai_call';
                    messages: {
                      content: string;
                      role: string;
                    }[];
                    meta?: {
                      [key: string]: string;
                    };
                    model_requested: string;
                    model_returned: string;
                    prompt_version: string;
                    raw_text: string;
                    tokens: {
                      completion: number;
                      prompt: number;
                    };
                    validation_errors: string[];
                  }
                | {
                    error_code?: string;
                    /** @enum {string} */
                    kind: 'http_call';
                    replayed: boolean;
                    status: number | null;
                  }
              )[];
              duration_ms: number | null;
              error: {
                body?: unknown;
                code: string;
                message: string;
                status?: number;
              } | null;
              finished_at: string | null;
              idempotency_key: string | null;
              input: unknown;
              next_attempt_at: string | null;
              node_id: string;
              output: unknown;
              resume_at: string | null;
              /** Format: date-time */
              started_at: string;
              /** @enum {string} */
              status:
                'dispatching' | 'retry_wait' | 'waiting' | 'succeeded' | 'failed' | 'cancelled';
              step_seq: number;
              tokens: {
                completion: number;
                prompt: number;
              } | null;
              type: string;
            };
          };
        };
        /** @description Default Response */
        400: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              error: {
                /** @enum {string} */
                code:
                  | 'unauthorized'
                  | 'forbidden'
                  | 'webhook_secret_missing'
                  | 'webhook_secret_invalid'
                  | 'not_found'
                  | 'invalid_request'
                  | 'payload_too_large'
                  | 'unsupported_media_type'
                  | 'invalid_trigger_type'
                  | 'missing_trigger_config'
                  | 'unknown_trigger_config'
                  | 'invalid_cron'
                  | 'dangling_entry'
                  | 'duplicate_node_id'
                  | 'invalid_node_type'
                  | 'missing_required_param'
                  | 'unknown_param'
                  | 'invalid_param_type'
                  | 'invalid_enum_value'
                  | 'invalid_output_schema'
                  | 'invalid_edge'
                  | 'dangling_reference'
                  | 'invalid_template'
                  | 'invalid_secret_ref'
                  | 'invalid_usage'
                  | 'invalid_input_schema'
                  | 'workflow_already_exists'
                  | 'workflow_changed'
                  | 'workflow_not_published'
                  | 'idempotency_key_reused'
                  | 'approval_already_decided'
                  | 'run_already_terminal'
                  | 'run_not_finished'
                  | 'bulk_action_active'
                  | 'bulk_count_changed'
                  | 'retention_unavailable'
                  | 'feature_disabled'
                  | 'rate_limited'
                  | 'queue_full'
                  | 'range_too_large'
                  | 'compile_failed'
                  | 'compile_upstream_failed'
                  | 'secrets_unavailable'
                  | 'secret_missing'
                  | 'webhook_signature_missing'
                  | 'webhook_signature_invalid'
                  | 'database_unavailable'
                  | 'database_busy'
                  | 'draining'
                  | 'internal_error';
                details?: {
                  code: string;
                  message: string;
                  path: string;
                }[];
                message: string;
              };
            };
          };
        };
        /** @description Default Response */
        401: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              error: {
                /** @enum {string} */
                code:
                  | 'unauthorized'
                  | 'forbidden'
                  | 'webhook_secret_missing'
                  | 'webhook_secret_invalid'
                  | 'not_found'
                  | 'invalid_request'
                  | 'payload_too_large'
                  | 'unsupported_media_type'
                  | 'invalid_trigger_type'
                  | 'missing_trigger_config'
                  | 'unknown_trigger_config'
                  | 'invalid_cron'
                  | 'dangling_entry'
                  | 'duplicate_node_id'
                  | 'invalid_node_type'
                  | 'missing_required_param'
                  | 'unknown_param'
                  | 'invalid_param_type'
                  | 'invalid_enum_value'
                  | 'invalid_output_schema'
                  | 'invalid_edge'
                  | 'dangling_reference'
                  | 'invalid_template'
                  | 'invalid_secret_ref'
                  | 'invalid_usage'
                  | 'invalid_input_schema'
                  | 'workflow_already_exists'
                  | 'workflow_changed'
                  | 'workflow_not_published'
                  | 'idempotency_key_reused'
                  | 'approval_already_decided'
                  | 'run_already_terminal'
                  | 'run_not_finished'
                  | 'bulk_action_active'
                  | 'bulk_count_changed'
                  | 'retention_unavailable'
                  | 'feature_disabled'
                  | 'rate_limited'
                  | 'queue_full'
                  | 'range_too_large'
                  | 'compile_failed'
                  | 'compile_upstream_failed'
                  | 'secrets_unavailable'
                  | 'secret_missing'
                  | 'webhook_signature_missing'
                  | 'webhook_signature_invalid'
                  | 'database_unavailable'
                  | 'database_busy'
                  | 'draining'
                  | 'internal_error';
                details?: {
                  code: string;
                  message: string;
                  path: string;
                }[];
                message: string;
              };
            };
          };
        };
        /** @description Default Response */
        404: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              error: {
                /** @enum {string} */
                code:
                  | 'unauthorized'
                  | 'forbidden'
                  | 'webhook_secret_missing'
                  | 'webhook_secret_invalid'
                  | 'not_found'
                  | 'invalid_request'
                  | 'payload_too_large'
                  | 'unsupported_media_type'
                  | 'invalid_trigger_type'
                  | 'missing_trigger_config'
                  | 'unknown_trigger_config'
                  | 'invalid_cron'
                  | 'dangling_entry'
                  | 'duplicate_node_id'
                  | 'invalid_node_type'
                  | 'missing_required_param'
                  | 'unknown_param'
                  | 'invalid_param_type'
                  | 'invalid_enum_value'
                  | 'invalid_output_schema'
                  | 'invalid_edge'
                  | 'dangling_reference'
                  | 'invalid_template'
                  | 'invalid_secret_ref'
                  | 'invalid_usage'
                  | 'invalid_input_schema'
                  | 'workflow_already_exists'
                  | 'workflow_changed'
                  | 'workflow_not_published'
                  | 'idempotency_key_reused'
                  | 'approval_already_decided'
                  | 'run_already_terminal'
                  | 'run_not_finished'
                  | 'bulk_action_active'
                  | 'bulk_count_changed'
                  | 'retention_unavailable'
                  | 'feature_disabled'
                  | 'rate_limited'
                  | 'queue_full'
                  | 'range_too_large'
                  | 'compile_failed'
                  | 'compile_upstream_failed'
                  | 'secrets_unavailable'
                  | 'secret_missing'
                  | 'webhook_signature_missing'
                  | 'webhook_signature_invalid'
                  | 'database_unavailable'
                  | 'database_busy'
                  | 'draining'
                  | 'internal_error';
                details?: {
                  code: string;
                  message: string;
                  path: string;
                }[];
                message: string;
              };
            };
          };
        };
        /** @description Default Response */
        500: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              error: {
                /** @enum {string} */
                code:
                  | 'unauthorized'
                  | 'forbidden'
                  | 'webhook_secret_missing'
                  | 'webhook_secret_invalid'
                  | 'not_found'
                  | 'invalid_request'
                  | 'payload_too_large'
                  | 'unsupported_media_type'
                  | 'invalid_trigger_type'
                  | 'missing_trigger_config'
                  | 'unknown_trigger_config'
                  | 'invalid_cron'
                  | 'dangling_entry'
                  | 'duplicate_node_id'
                  | 'invalid_node_type'
                  | 'missing_required_param'
                  | 'unknown_param'
                  | 'invalid_param_type'
                  | 'invalid_enum_value'
                  | 'invalid_output_schema'
                  | 'invalid_edge'
                  | 'dangling_reference'
                  | 'invalid_template'
                  | 'invalid_secret_ref'
                  | 'invalid_usage'
                  | 'invalid_input_schema'
                  | 'workflow_already_exists'
                  | 'workflow_changed'
                  | 'workflow_not_published'
                  | 'idempotency_key_reused'
                  | 'approval_already_decided'
                  | 'run_already_terminal'
                  | 'run_not_finished'
                  | 'bulk_action_active'
                  | 'bulk_count_changed'
                  | 'retention_unavailable'
                  | 'feature_disabled'
                  | 'rate_limited'
                  | 'queue_full'
                  | 'range_too_large'
                  | 'compile_failed'
                  | 'compile_upstream_failed'
                  | 'secrets_unavailable'
                  | 'secret_missing'
                  | 'webhook_signature_missing'
                  | 'webhook_signature_invalid'
                  | 'database_unavailable'
                  | 'database_busy'
                  | 'draining'
                  | 'internal_error';
                details?: {
                  code: string;
                  message: string;
                  path: string;
                }[];
                message: string;
              };
            };
          };
        };
        /** @description Default Response */
        503: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              error: {
                /** @enum {string} */
                code:
                  | 'unauthorized'
                  | 'forbidden'
                  | 'webhook_secret_missing'
                  | 'webhook_secret_invalid'
                  | 'not_found'
                  | 'invalid_request'
                  | 'payload_too_large'
                  | 'unsupported_media_type'
                  | 'invalid_trigger_type'
                  | 'missing_trigger_config'
                  | 'unknown_trigger_config'
                  | 'invalid_cron'
                  | 'dangling_entry'
                  | 'duplicate_node_id'
                  | 'invalid_node_type'
                  | 'missing_required_param'
                  | 'unknown_param'
                  | 'invalid_param_type'
                  | 'invalid_enum_value'
                  | 'invalid_output_schema'
                  | 'invalid_edge'
                  | 'dangling_reference'
                  | 'invalid_template'
                  | 'invalid_secret_ref'
                  | 'invalid_usage'
                  | 'invalid_input_schema'
                  | 'workflow_already_exists'
                  | 'workflow_changed'
                  | 'workflow_not_published'
                  | 'idempotency_key_reused'
                  | 'approval_already_decided'
                  | 'run_already_terminal'
                  | 'run_not_finished'
                  | 'bulk_action_active'
                  | 'bulk_count_changed'
                  | 'retention_unavailable'
                  | 'feature_disabled'
                  | 'rate_limited'
                  | 'queue_full'
                  | 'range_too_large'
                  | 'compile_failed'
                  | 'compile_upstream_failed'
                  | 'secrets_unavailable'
                  | 'secret_missing'
                  | 'webhook_signature_missing'
                  | 'webhook_signature_invalid'
                  | 'database_unavailable'
                  | 'database_busy'
                  | 'draining'
                  | 'internal_error';
                details?: {
                  code: string;
                  message: string;
                  path: string;
                }[];
                message: string;
              };
            };
          };
        };
      };
    };
    put?: never;
    post?: never;
    delete?: never;
    options?: never;
    head?: never;
    patch?: never;
    trace?: never;
  };
  '/secrets': {
    parameters: {
      query?: never;
      header?: never;
      path?: never;
      cookie?: never;
    };
    get: {
      parameters: {
        query?: never;
        header?: never;
        path?: never;
        cookie?: never;
      };
      requestBody?: never;
      responses: {
        /** @description Default Response */
        200: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              secrets: {
                current_version: number | null;
                name: string;
                /** Format: date-time */
                updated_at: string;
                versions: number;
              }[];
            };
          };
        };
        /** @description Default Response */
        401: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              error: {
                /** @enum {string} */
                code:
                  | 'unauthorized'
                  | 'forbidden'
                  | 'webhook_secret_missing'
                  | 'webhook_secret_invalid'
                  | 'not_found'
                  | 'invalid_request'
                  | 'payload_too_large'
                  | 'unsupported_media_type'
                  | 'invalid_trigger_type'
                  | 'missing_trigger_config'
                  | 'unknown_trigger_config'
                  | 'invalid_cron'
                  | 'dangling_entry'
                  | 'duplicate_node_id'
                  | 'invalid_node_type'
                  | 'missing_required_param'
                  | 'unknown_param'
                  | 'invalid_param_type'
                  | 'invalid_enum_value'
                  | 'invalid_output_schema'
                  | 'invalid_edge'
                  | 'dangling_reference'
                  | 'invalid_template'
                  | 'invalid_secret_ref'
                  | 'invalid_usage'
                  | 'invalid_input_schema'
                  | 'workflow_already_exists'
                  | 'workflow_changed'
                  | 'workflow_not_published'
                  | 'idempotency_key_reused'
                  | 'approval_already_decided'
                  | 'run_already_terminal'
                  | 'run_not_finished'
                  | 'bulk_action_active'
                  | 'bulk_count_changed'
                  | 'retention_unavailable'
                  | 'feature_disabled'
                  | 'rate_limited'
                  | 'queue_full'
                  | 'range_too_large'
                  | 'compile_failed'
                  | 'compile_upstream_failed'
                  | 'secrets_unavailable'
                  | 'secret_missing'
                  | 'webhook_signature_missing'
                  | 'webhook_signature_invalid'
                  | 'database_unavailable'
                  | 'database_busy'
                  | 'draining'
                  | 'internal_error';
                details?: {
                  code: string;
                  message: string;
                  path: string;
                }[];
                message: string;
              };
            };
          };
        };
        /** @description Default Response */
        403: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              error: {
                /** @enum {string} */
                code:
                  | 'unauthorized'
                  | 'forbidden'
                  | 'webhook_secret_missing'
                  | 'webhook_secret_invalid'
                  | 'not_found'
                  | 'invalid_request'
                  | 'payload_too_large'
                  | 'unsupported_media_type'
                  | 'invalid_trigger_type'
                  | 'missing_trigger_config'
                  | 'unknown_trigger_config'
                  | 'invalid_cron'
                  | 'dangling_entry'
                  | 'duplicate_node_id'
                  | 'invalid_node_type'
                  | 'missing_required_param'
                  | 'unknown_param'
                  | 'invalid_param_type'
                  | 'invalid_enum_value'
                  | 'invalid_output_schema'
                  | 'invalid_edge'
                  | 'dangling_reference'
                  | 'invalid_template'
                  | 'invalid_secret_ref'
                  | 'invalid_usage'
                  | 'invalid_input_schema'
                  | 'workflow_already_exists'
                  | 'workflow_changed'
                  | 'workflow_not_published'
                  | 'idempotency_key_reused'
                  | 'approval_already_decided'
                  | 'run_already_terminal'
                  | 'run_not_finished'
                  | 'bulk_action_active'
                  | 'bulk_count_changed'
                  | 'retention_unavailable'
                  | 'feature_disabled'
                  | 'rate_limited'
                  | 'queue_full'
                  | 'range_too_large'
                  | 'compile_failed'
                  | 'compile_upstream_failed'
                  | 'secrets_unavailable'
                  | 'secret_missing'
                  | 'webhook_signature_missing'
                  | 'webhook_signature_invalid'
                  | 'database_unavailable'
                  | 'database_busy'
                  | 'draining'
                  | 'internal_error';
                details?: {
                  code: string;
                  message: string;
                  path: string;
                }[];
                message: string;
              };
            };
          };
        };
        /** @description Default Response */
        500: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              error: {
                /** @enum {string} */
                code:
                  | 'unauthorized'
                  | 'forbidden'
                  | 'webhook_secret_missing'
                  | 'webhook_secret_invalid'
                  | 'not_found'
                  | 'invalid_request'
                  | 'payload_too_large'
                  | 'unsupported_media_type'
                  | 'invalid_trigger_type'
                  | 'missing_trigger_config'
                  | 'unknown_trigger_config'
                  | 'invalid_cron'
                  | 'dangling_entry'
                  | 'duplicate_node_id'
                  | 'invalid_node_type'
                  | 'missing_required_param'
                  | 'unknown_param'
                  | 'invalid_param_type'
                  | 'invalid_enum_value'
                  | 'invalid_output_schema'
                  | 'invalid_edge'
                  | 'dangling_reference'
                  | 'invalid_template'
                  | 'invalid_secret_ref'
                  | 'invalid_usage'
                  | 'invalid_input_schema'
                  | 'workflow_already_exists'
                  | 'workflow_changed'
                  | 'workflow_not_published'
                  | 'idempotency_key_reused'
                  | 'approval_already_decided'
                  | 'run_already_terminal'
                  | 'run_not_finished'
                  | 'bulk_action_active'
                  | 'bulk_count_changed'
                  | 'retention_unavailable'
                  | 'feature_disabled'
                  | 'rate_limited'
                  | 'queue_full'
                  | 'range_too_large'
                  | 'compile_failed'
                  | 'compile_upstream_failed'
                  | 'secrets_unavailable'
                  | 'secret_missing'
                  | 'webhook_signature_missing'
                  | 'webhook_signature_invalid'
                  | 'database_unavailable'
                  | 'database_busy'
                  | 'draining'
                  | 'internal_error';
                details?: {
                  code: string;
                  message: string;
                  path: string;
                }[];
                message: string;
              };
            };
          };
        };
        /** @description Default Response */
        503: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              error: {
                /** @enum {string} */
                code:
                  | 'unauthorized'
                  | 'forbidden'
                  | 'webhook_secret_missing'
                  | 'webhook_secret_invalid'
                  | 'not_found'
                  | 'invalid_request'
                  | 'payload_too_large'
                  | 'unsupported_media_type'
                  | 'invalid_trigger_type'
                  | 'missing_trigger_config'
                  | 'unknown_trigger_config'
                  | 'invalid_cron'
                  | 'dangling_entry'
                  | 'duplicate_node_id'
                  | 'invalid_node_type'
                  | 'missing_required_param'
                  | 'unknown_param'
                  | 'invalid_param_type'
                  | 'invalid_enum_value'
                  | 'invalid_output_schema'
                  | 'invalid_edge'
                  | 'dangling_reference'
                  | 'invalid_template'
                  | 'invalid_secret_ref'
                  | 'invalid_usage'
                  | 'invalid_input_schema'
                  | 'workflow_already_exists'
                  | 'workflow_changed'
                  | 'workflow_not_published'
                  | 'idempotency_key_reused'
                  | 'approval_already_decided'
                  | 'run_already_terminal'
                  | 'run_not_finished'
                  | 'bulk_action_active'
                  | 'bulk_count_changed'
                  | 'retention_unavailable'
                  | 'feature_disabled'
                  | 'rate_limited'
                  | 'queue_full'
                  | 'range_too_large'
                  | 'compile_failed'
                  | 'compile_upstream_failed'
                  | 'secrets_unavailable'
                  | 'secret_missing'
                  | 'webhook_signature_missing'
                  | 'webhook_signature_invalid'
                  | 'database_unavailable'
                  | 'database_busy'
                  | 'draining'
                  | 'internal_error';
                details?: {
                  code: string;
                  message: string;
                  path: string;
                }[];
                message: string;
              };
            };
          };
        };
      };
    };
    put?: never;
    post?: never;
    delete?: never;
    options?: never;
    head?: never;
    patch?: never;
    trace?: never;
  };
  '/secrets/{name}': {
    parameters: {
      query?: never;
      header?: never;
      path?: never;
      cookie?: never;
    };
    get: {
      parameters: {
        query?: never;
        header?: never;
        path: {
          name: string;
        };
        cookie?: never;
      };
      requestBody?: never;
      responses: {
        /** @description Default Response */
        200: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              /** @description Newest active version; null when all are revoked */
              current_version: number | null;
              name: string;
              versions: {
                /** Format: date-time */
                created_at: string;
                name: string;
                revoked_at: string | null;
                /** @enum {string} */
                status: 'active' | 'revoked';
                version: number;
              }[];
            };
          };
        };
        /** @description Default Response */
        400: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              error: {
                /** @enum {string} */
                code:
                  | 'unauthorized'
                  | 'forbidden'
                  | 'webhook_secret_missing'
                  | 'webhook_secret_invalid'
                  | 'not_found'
                  | 'invalid_request'
                  | 'payload_too_large'
                  | 'unsupported_media_type'
                  | 'invalid_trigger_type'
                  | 'missing_trigger_config'
                  | 'unknown_trigger_config'
                  | 'invalid_cron'
                  | 'dangling_entry'
                  | 'duplicate_node_id'
                  | 'invalid_node_type'
                  | 'missing_required_param'
                  | 'unknown_param'
                  | 'invalid_param_type'
                  | 'invalid_enum_value'
                  | 'invalid_output_schema'
                  | 'invalid_edge'
                  | 'dangling_reference'
                  | 'invalid_template'
                  | 'invalid_secret_ref'
                  | 'invalid_usage'
                  | 'invalid_input_schema'
                  | 'workflow_already_exists'
                  | 'workflow_changed'
                  | 'workflow_not_published'
                  | 'idempotency_key_reused'
                  | 'approval_already_decided'
                  | 'run_already_terminal'
                  | 'run_not_finished'
                  | 'bulk_action_active'
                  | 'bulk_count_changed'
                  | 'retention_unavailable'
                  | 'feature_disabled'
                  | 'rate_limited'
                  | 'queue_full'
                  | 'range_too_large'
                  | 'compile_failed'
                  | 'compile_upstream_failed'
                  | 'secrets_unavailable'
                  | 'secret_missing'
                  | 'webhook_signature_missing'
                  | 'webhook_signature_invalid'
                  | 'database_unavailable'
                  | 'database_busy'
                  | 'draining'
                  | 'internal_error';
                details?: {
                  code: string;
                  message: string;
                  path: string;
                }[];
                message: string;
              };
            };
          };
        };
        /** @description Default Response */
        401: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              error: {
                /** @enum {string} */
                code:
                  | 'unauthorized'
                  | 'forbidden'
                  | 'webhook_secret_missing'
                  | 'webhook_secret_invalid'
                  | 'not_found'
                  | 'invalid_request'
                  | 'payload_too_large'
                  | 'unsupported_media_type'
                  | 'invalid_trigger_type'
                  | 'missing_trigger_config'
                  | 'unknown_trigger_config'
                  | 'invalid_cron'
                  | 'dangling_entry'
                  | 'duplicate_node_id'
                  | 'invalid_node_type'
                  | 'missing_required_param'
                  | 'unknown_param'
                  | 'invalid_param_type'
                  | 'invalid_enum_value'
                  | 'invalid_output_schema'
                  | 'invalid_edge'
                  | 'dangling_reference'
                  | 'invalid_template'
                  | 'invalid_secret_ref'
                  | 'invalid_usage'
                  | 'invalid_input_schema'
                  | 'workflow_already_exists'
                  | 'workflow_changed'
                  | 'workflow_not_published'
                  | 'idempotency_key_reused'
                  | 'approval_already_decided'
                  | 'run_already_terminal'
                  | 'run_not_finished'
                  | 'bulk_action_active'
                  | 'bulk_count_changed'
                  | 'retention_unavailable'
                  | 'feature_disabled'
                  | 'rate_limited'
                  | 'queue_full'
                  | 'range_too_large'
                  | 'compile_failed'
                  | 'compile_upstream_failed'
                  | 'secrets_unavailable'
                  | 'secret_missing'
                  | 'webhook_signature_missing'
                  | 'webhook_signature_invalid'
                  | 'database_unavailable'
                  | 'database_busy'
                  | 'draining'
                  | 'internal_error';
                details?: {
                  code: string;
                  message: string;
                  path: string;
                }[];
                message: string;
              };
            };
          };
        };
        /** @description Default Response */
        403: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              error: {
                /** @enum {string} */
                code:
                  | 'unauthorized'
                  | 'forbidden'
                  | 'webhook_secret_missing'
                  | 'webhook_secret_invalid'
                  | 'not_found'
                  | 'invalid_request'
                  | 'payload_too_large'
                  | 'unsupported_media_type'
                  | 'invalid_trigger_type'
                  | 'missing_trigger_config'
                  | 'unknown_trigger_config'
                  | 'invalid_cron'
                  | 'dangling_entry'
                  | 'duplicate_node_id'
                  | 'invalid_node_type'
                  | 'missing_required_param'
                  | 'unknown_param'
                  | 'invalid_param_type'
                  | 'invalid_enum_value'
                  | 'invalid_output_schema'
                  | 'invalid_edge'
                  | 'dangling_reference'
                  | 'invalid_template'
                  | 'invalid_secret_ref'
                  | 'invalid_usage'
                  | 'invalid_input_schema'
                  | 'workflow_already_exists'
                  | 'workflow_changed'
                  | 'workflow_not_published'
                  | 'idempotency_key_reused'
                  | 'approval_already_decided'
                  | 'run_already_terminal'
                  | 'run_not_finished'
                  | 'bulk_action_active'
                  | 'bulk_count_changed'
                  | 'retention_unavailable'
                  | 'feature_disabled'
                  | 'rate_limited'
                  | 'queue_full'
                  | 'range_too_large'
                  | 'compile_failed'
                  | 'compile_upstream_failed'
                  | 'secrets_unavailable'
                  | 'secret_missing'
                  | 'webhook_signature_missing'
                  | 'webhook_signature_invalid'
                  | 'database_unavailable'
                  | 'database_busy'
                  | 'draining'
                  | 'internal_error';
                details?: {
                  code: string;
                  message: string;
                  path: string;
                }[];
                message: string;
              };
            };
          };
        };
        /** @description Default Response */
        404: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              error: {
                /** @enum {string} */
                code:
                  | 'unauthorized'
                  | 'forbidden'
                  | 'webhook_secret_missing'
                  | 'webhook_secret_invalid'
                  | 'not_found'
                  | 'invalid_request'
                  | 'payload_too_large'
                  | 'unsupported_media_type'
                  | 'invalid_trigger_type'
                  | 'missing_trigger_config'
                  | 'unknown_trigger_config'
                  | 'invalid_cron'
                  | 'dangling_entry'
                  | 'duplicate_node_id'
                  | 'invalid_node_type'
                  | 'missing_required_param'
                  | 'unknown_param'
                  | 'invalid_param_type'
                  | 'invalid_enum_value'
                  | 'invalid_output_schema'
                  | 'invalid_edge'
                  | 'dangling_reference'
                  | 'invalid_template'
                  | 'invalid_secret_ref'
                  | 'invalid_usage'
                  | 'invalid_input_schema'
                  | 'workflow_already_exists'
                  | 'workflow_changed'
                  | 'workflow_not_published'
                  | 'idempotency_key_reused'
                  | 'approval_already_decided'
                  | 'run_already_terminal'
                  | 'run_not_finished'
                  | 'bulk_action_active'
                  | 'bulk_count_changed'
                  | 'retention_unavailable'
                  | 'feature_disabled'
                  | 'rate_limited'
                  | 'queue_full'
                  | 'range_too_large'
                  | 'compile_failed'
                  | 'compile_upstream_failed'
                  | 'secrets_unavailable'
                  | 'secret_missing'
                  | 'webhook_signature_missing'
                  | 'webhook_signature_invalid'
                  | 'database_unavailable'
                  | 'database_busy'
                  | 'draining'
                  | 'internal_error';
                details?: {
                  code: string;
                  message: string;
                  path: string;
                }[];
                message: string;
              };
            };
          };
        };
        /** @description Default Response */
        500: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              error: {
                /** @enum {string} */
                code:
                  | 'unauthorized'
                  | 'forbidden'
                  | 'webhook_secret_missing'
                  | 'webhook_secret_invalid'
                  | 'not_found'
                  | 'invalid_request'
                  | 'payload_too_large'
                  | 'unsupported_media_type'
                  | 'invalid_trigger_type'
                  | 'missing_trigger_config'
                  | 'unknown_trigger_config'
                  | 'invalid_cron'
                  | 'dangling_entry'
                  | 'duplicate_node_id'
                  | 'invalid_node_type'
                  | 'missing_required_param'
                  | 'unknown_param'
                  | 'invalid_param_type'
                  | 'invalid_enum_value'
                  | 'invalid_output_schema'
                  | 'invalid_edge'
                  | 'dangling_reference'
                  | 'invalid_template'
                  | 'invalid_secret_ref'
                  | 'invalid_usage'
                  | 'invalid_input_schema'
                  | 'workflow_already_exists'
                  | 'workflow_changed'
                  | 'workflow_not_published'
                  | 'idempotency_key_reused'
                  | 'approval_already_decided'
                  | 'run_already_terminal'
                  | 'run_not_finished'
                  | 'bulk_action_active'
                  | 'bulk_count_changed'
                  | 'retention_unavailable'
                  | 'feature_disabled'
                  | 'rate_limited'
                  | 'queue_full'
                  | 'range_too_large'
                  | 'compile_failed'
                  | 'compile_upstream_failed'
                  | 'secrets_unavailable'
                  | 'secret_missing'
                  | 'webhook_signature_missing'
                  | 'webhook_signature_invalid'
                  | 'database_unavailable'
                  | 'database_busy'
                  | 'draining'
                  | 'internal_error';
                details?: {
                  code: string;
                  message: string;
                  path: string;
                }[];
                message: string;
              };
            };
          };
        };
        /** @description Default Response */
        503: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              error: {
                /** @enum {string} */
                code:
                  | 'unauthorized'
                  | 'forbidden'
                  | 'webhook_secret_missing'
                  | 'webhook_secret_invalid'
                  | 'not_found'
                  | 'invalid_request'
                  | 'payload_too_large'
                  | 'unsupported_media_type'
                  | 'invalid_trigger_type'
                  | 'missing_trigger_config'
                  | 'unknown_trigger_config'
                  | 'invalid_cron'
                  | 'dangling_entry'
                  | 'duplicate_node_id'
                  | 'invalid_node_type'
                  | 'missing_required_param'
                  | 'unknown_param'
                  | 'invalid_param_type'
                  | 'invalid_enum_value'
                  | 'invalid_output_schema'
                  | 'invalid_edge'
                  | 'dangling_reference'
                  | 'invalid_template'
                  | 'invalid_secret_ref'
                  | 'invalid_usage'
                  | 'invalid_input_schema'
                  | 'workflow_already_exists'
                  | 'workflow_changed'
                  | 'workflow_not_published'
                  | 'idempotency_key_reused'
                  | 'approval_already_decided'
                  | 'run_already_terminal'
                  | 'run_not_finished'
                  | 'bulk_action_active'
                  | 'bulk_count_changed'
                  | 'retention_unavailable'
                  | 'feature_disabled'
                  | 'rate_limited'
                  | 'queue_full'
                  | 'range_too_large'
                  | 'compile_failed'
                  | 'compile_upstream_failed'
                  | 'secrets_unavailable'
                  | 'secret_missing'
                  | 'webhook_signature_missing'
                  | 'webhook_signature_invalid'
                  | 'database_unavailable'
                  | 'database_busy'
                  | 'draining'
                  | 'internal_error';
                details?: {
                  code: string;
                  message: string;
                  path: string;
                }[];
                message: string;
              };
            };
          };
        };
      };
    };
    put: {
      parameters: {
        query?: never;
        header?: never;
        path: {
          name: string;
        };
        cookie?: never;
      };
      requestBody: {
        content: {
          'application/json': {
            value: string;
          };
        };
      };
      responses: {
        /** @description Default Response */
        201: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              /** Format: date-time */
              created_at: string;
              name: string;
              revoked_at: string | null;
              /** @enum {string} */
              status: 'active' | 'revoked';
              version: number;
            };
          };
        };
        /** @description Default Response */
        400: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              error: {
                /** @enum {string} */
                code:
                  | 'unauthorized'
                  | 'forbidden'
                  | 'webhook_secret_missing'
                  | 'webhook_secret_invalid'
                  | 'not_found'
                  | 'invalid_request'
                  | 'payload_too_large'
                  | 'unsupported_media_type'
                  | 'invalid_trigger_type'
                  | 'missing_trigger_config'
                  | 'unknown_trigger_config'
                  | 'invalid_cron'
                  | 'dangling_entry'
                  | 'duplicate_node_id'
                  | 'invalid_node_type'
                  | 'missing_required_param'
                  | 'unknown_param'
                  | 'invalid_param_type'
                  | 'invalid_enum_value'
                  | 'invalid_output_schema'
                  | 'invalid_edge'
                  | 'dangling_reference'
                  | 'invalid_template'
                  | 'invalid_secret_ref'
                  | 'invalid_usage'
                  | 'invalid_input_schema'
                  | 'workflow_already_exists'
                  | 'workflow_changed'
                  | 'workflow_not_published'
                  | 'idempotency_key_reused'
                  | 'approval_already_decided'
                  | 'run_already_terminal'
                  | 'run_not_finished'
                  | 'bulk_action_active'
                  | 'bulk_count_changed'
                  | 'retention_unavailable'
                  | 'feature_disabled'
                  | 'rate_limited'
                  | 'queue_full'
                  | 'range_too_large'
                  | 'compile_failed'
                  | 'compile_upstream_failed'
                  | 'secrets_unavailable'
                  | 'secret_missing'
                  | 'webhook_signature_missing'
                  | 'webhook_signature_invalid'
                  | 'database_unavailable'
                  | 'database_busy'
                  | 'draining'
                  | 'internal_error';
                details?: {
                  code: string;
                  message: string;
                  path: string;
                }[];
                message: string;
              };
            };
          };
        };
        /** @description Default Response */
        401: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              error: {
                /** @enum {string} */
                code:
                  | 'unauthorized'
                  | 'forbidden'
                  | 'webhook_secret_missing'
                  | 'webhook_secret_invalid'
                  | 'not_found'
                  | 'invalid_request'
                  | 'payload_too_large'
                  | 'unsupported_media_type'
                  | 'invalid_trigger_type'
                  | 'missing_trigger_config'
                  | 'unknown_trigger_config'
                  | 'invalid_cron'
                  | 'dangling_entry'
                  | 'duplicate_node_id'
                  | 'invalid_node_type'
                  | 'missing_required_param'
                  | 'unknown_param'
                  | 'invalid_param_type'
                  | 'invalid_enum_value'
                  | 'invalid_output_schema'
                  | 'invalid_edge'
                  | 'dangling_reference'
                  | 'invalid_template'
                  | 'invalid_secret_ref'
                  | 'invalid_usage'
                  | 'invalid_input_schema'
                  | 'workflow_already_exists'
                  | 'workflow_changed'
                  | 'workflow_not_published'
                  | 'idempotency_key_reused'
                  | 'approval_already_decided'
                  | 'run_already_terminal'
                  | 'run_not_finished'
                  | 'bulk_action_active'
                  | 'bulk_count_changed'
                  | 'retention_unavailable'
                  | 'feature_disabled'
                  | 'rate_limited'
                  | 'queue_full'
                  | 'range_too_large'
                  | 'compile_failed'
                  | 'compile_upstream_failed'
                  | 'secrets_unavailable'
                  | 'secret_missing'
                  | 'webhook_signature_missing'
                  | 'webhook_signature_invalid'
                  | 'database_unavailable'
                  | 'database_busy'
                  | 'draining'
                  | 'internal_error';
                details?: {
                  code: string;
                  message: string;
                  path: string;
                }[];
                message: string;
              };
            };
          };
        };
        /** @description Default Response */
        403: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              error: {
                /** @enum {string} */
                code:
                  | 'unauthorized'
                  | 'forbidden'
                  | 'webhook_secret_missing'
                  | 'webhook_secret_invalid'
                  | 'not_found'
                  | 'invalid_request'
                  | 'payload_too_large'
                  | 'unsupported_media_type'
                  | 'invalid_trigger_type'
                  | 'missing_trigger_config'
                  | 'unknown_trigger_config'
                  | 'invalid_cron'
                  | 'dangling_entry'
                  | 'duplicate_node_id'
                  | 'invalid_node_type'
                  | 'missing_required_param'
                  | 'unknown_param'
                  | 'invalid_param_type'
                  | 'invalid_enum_value'
                  | 'invalid_output_schema'
                  | 'invalid_edge'
                  | 'dangling_reference'
                  | 'invalid_template'
                  | 'invalid_secret_ref'
                  | 'invalid_usage'
                  | 'invalid_input_schema'
                  | 'workflow_already_exists'
                  | 'workflow_changed'
                  | 'workflow_not_published'
                  | 'idempotency_key_reused'
                  | 'approval_already_decided'
                  | 'run_already_terminal'
                  | 'run_not_finished'
                  | 'bulk_action_active'
                  | 'bulk_count_changed'
                  | 'retention_unavailable'
                  | 'feature_disabled'
                  | 'rate_limited'
                  | 'queue_full'
                  | 'range_too_large'
                  | 'compile_failed'
                  | 'compile_upstream_failed'
                  | 'secrets_unavailable'
                  | 'secret_missing'
                  | 'webhook_signature_missing'
                  | 'webhook_signature_invalid'
                  | 'database_unavailable'
                  | 'database_busy'
                  | 'draining'
                  | 'internal_error';
                details?: {
                  code: string;
                  message: string;
                  path: string;
                }[];
                message: string;
              };
            };
          };
        };
        /** @description Default Response */
        404: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              error: {
                /** @enum {string} */
                code:
                  | 'unauthorized'
                  | 'forbidden'
                  | 'webhook_secret_missing'
                  | 'webhook_secret_invalid'
                  | 'not_found'
                  | 'invalid_request'
                  | 'payload_too_large'
                  | 'unsupported_media_type'
                  | 'invalid_trigger_type'
                  | 'missing_trigger_config'
                  | 'unknown_trigger_config'
                  | 'invalid_cron'
                  | 'dangling_entry'
                  | 'duplicate_node_id'
                  | 'invalid_node_type'
                  | 'missing_required_param'
                  | 'unknown_param'
                  | 'invalid_param_type'
                  | 'invalid_enum_value'
                  | 'invalid_output_schema'
                  | 'invalid_edge'
                  | 'dangling_reference'
                  | 'invalid_template'
                  | 'invalid_secret_ref'
                  | 'invalid_usage'
                  | 'invalid_input_schema'
                  | 'workflow_already_exists'
                  | 'workflow_changed'
                  | 'workflow_not_published'
                  | 'idempotency_key_reused'
                  | 'approval_already_decided'
                  | 'run_already_terminal'
                  | 'run_not_finished'
                  | 'bulk_action_active'
                  | 'bulk_count_changed'
                  | 'retention_unavailable'
                  | 'feature_disabled'
                  | 'rate_limited'
                  | 'queue_full'
                  | 'range_too_large'
                  | 'compile_failed'
                  | 'compile_upstream_failed'
                  | 'secrets_unavailable'
                  | 'secret_missing'
                  | 'webhook_signature_missing'
                  | 'webhook_signature_invalid'
                  | 'database_unavailable'
                  | 'database_busy'
                  | 'draining'
                  | 'internal_error';
                details?: {
                  code: string;
                  message: string;
                  path: string;
                }[];
                message: string;
              };
            };
          };
        };
        /** @description Default Response */
        413: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              error: {
                /** @enum {string} */
                code:
                  | 'unauthorized'
                  | 'forbidden'
                  | 'webhook_secret_missing'
                  | 'webhook_secret_invalid'
                  | 'not_found'
                  | 'invalid_request'
                  | 'payload_too_large'
                  | 'unsupported_media_type'
                  | 'invalid_trigger_type'
                  | 'missing_trigger_config'
                  | 'unknown_trigger_config'
                  | 'invalid_cron'
                  | 'dangling_entry'
                  | 'duplicate_node_id'
                  | 'invalid_node_type'
                  | 'missing_required_param'
                  | 'unknown_param'
                  | 'invalid_param_type'
                  | 'invalid_enum_value'
                  | 'invalid_output_schema'
                  | 'invalid_edge'
                  | 'dangling_reference'
                  | 'invalid_template'
                  | 'invalid_secret_ref'
                  | 'invalid_usage'
                  | 'invalid_input_schema'
                  | 'workflow_already_exists'
                  | 'workflow_changed'
                  | 'workflow_not_published'
                  | 'idempotency_key_reused'
                  | 'approval_already_decided'
                  | 'run_already_terminal'
                  | 'run_not_finished'
                  | 'bulk_action_active'
                  | 'bulk_count_changed'
                  | 'retention_unavailable'
                  | 'feature_disabled'
                  | 'rate_limited'
                  | 'queue_full'
                  | 'range_too_large'
                  | 'compile_failed'
                  | 'compile_upstream_failed'
                  | 'secrets_unavailable'
                  | 'secret_missing'
                  | 'webhook_signature_missing'
                  | 'webhook_signature_invalid'
                  | 'database_unavailable'
                  | 'database_busy'
                  | 'draining'
                  | 'internal_error';
                details?: {
                  code: string;
                  message: string;
                  path: string;
                }[];
                message: string;
              };
            };
          };
        };
        /** @description Default Response */
        415: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              error: {
                /** @enum {string} */
                code:
                  | 'unauthorized'
                  | 'forbidden'
                  | 'webhook_secret_missing'
                  | 'webhook_secret_invalid'
                  | 'not_found'
                  | 'invalid_request'
                  | 'payload_too_large'
                  | 'unsupported_media_type'
                  | 'invalid_trigger_type'
                  | 'missing_trigger_config'
                  | 'unknown_trigger_config'
                  | 'invalid_cron'
                  | 'dangling_entry'
                  | 'duplicate_node_id'
                  | 'invalid_node_type'
                  | 'missing_required_param'
                  | 'unknown_param'
                  | 'invalid_param_type'
                  | 'invalid_enum_value'
                  | 'invalid_output_schema'
                  | 'invalid_edge'
                  | 'dangling_reference'
                  | 'invalid_template'
                  | 'invalid_secret_ref'
                  | 'invalid_usage'
                  | 'invalid_input_schema'
                  | 'workflow_already_exists'
                  | 'workflow_changed'
                  | 'workflow_not_published'
                  | 'idempotency_key_reused'
                  | 'approval_already_decided'
                  | 'run_already_terminal'
                  | 'run_not_finished'
                  | 'bulk_action_active'
                  | 'bulk_count_changed'
                  | 'retention_unavailable'
                  | 'feature_disabled'
                  | 'rate_limited'
                  | 'queue_full'
                  | 'range_too_large'
                  | 'compile_failed'
                  | 'compile_upstream_failed'
                  | 'secrets_unavailable'
                  | 'secret_missing'
                  | 'webhook_signature_missing'
                  | 'webhook_signature_invalid'
                  | 'database_unavailable'
                  | 'database_busy'
                  | 'draining'
                  | 'internal_error';
                details?: {
                  code: string;
                  message: string;
                  path: string;
                }[];
                message: string;
              };
            };
          };
        };
        /** @description Default Response */
        500: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              error: {
                /** @enum {string} */
                code:
                  | 'unauthorized'
                  | 'forbidden'
                  | 'webhook_secret_missing'
                  | 'webhook_secret_invalid'
                  | 'not_found'
                  | 'invalid_request'
                  | 'payload_too_large'
                  | 'unsupported_media_type'
                  | 'invalid_trigger_type'
                  | 'missing_trigger_config'
                  | 'unknown_trigger_config'
                  | 'invalid_cron'
                  | 'dangling_entry'
                  | 'duplicate_node_id'
                  | 'invalid_node_type'
                  | 'missing_required_param'
                  | 'unknown_param'
                  | 'invalid_param_type'
                  | 'invalid_enum_value'
                  | 'invalid_output_schema'
                  | 'invalid_edge'
                  | 'dangling_reference'
                  | 'invalid_template'
                  | 'invalid_secret_ref'
                  | 'invalid_usage'
                  | 'invalid_input_schema'
                  | 'workflow_already_exists'
                  | 'workflow_changed'
                  | 'workflow_not_published'
                  | 'idempotency_key_reused'
                  | 'approval_already_decided'
                  | 'run_already_terminal'
                  | 'run_not_finished'
                  | 'bulk_action_active'
                  | 'bulk_count_changed'
                  | 'retention_unavailable'
                  | 'feature_disabled'
                  | 'rate_limited'
                  | 'queue_full'
                  | 'range_too_large'
                  | 'compile_failed'
                  | 'compile_upstream_failed'
                  | 'secrets_unavailable'
                  | 'secret_missing'
                  | 'webhook_signature_missing'
                  | 'webhook_signature_invalid'
                  | 'database_unavailable'
                  | 'database_busy'
                  | 'draining'
                  | 'internal_error';
                details?: {
                  code: string;
                  message: string;
                  path: string;
                }[];
                message: string;
              };
            };
          };
        };
        /** @description Default Response */
        503: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              error: {
                /** @enum {string} */
                code:
                  | 'unauthorized'
                  | 'forbidden'
                  | 'webhook_secret_missing'
                  | 'webhook_secret_invalid'
                  | 'not_found'
                  | 'invalid_request'
                  | 'payload_too_large'
                  | 'unsupported_media_type'
                  | 'invalid_trigger_type'
                  | 'missing_trigger_config'
                  | 'unknown_trigger_config'
                  | 'invalid_cron'
                  | 'dangling_entry'
                  | 'duplicate_node_id'
                  | 'invalid_node_type'
                  | 'missing_required_param'
                  | 'unknown_param'
                  | 'invalid_param_type'
                  | 'invalid_enum_value'
                  | 'invalid_output_schema'
                  | 'invalid_edge'
                  | 'dangling_reference'
                  | 'invalid_template'
                  | 'invalid_secret_ref'
                  | 'invalid_usage'
                  | 'invalid_input_schema'
                  | 'workflow_already_exists'
                  | 'workflow_changed'
                  | 'workflow_not_published'
                  | 'idempotency_key_reused'
                  | 'approval_already_decided'
                  | 'run_already_terminal'
                  | 'run_not_finished'
                  | 'bulk_action_active'
                  | 'bulk_count_changed'
                  | 'retention_unavailable'
                  | 'feature_disabled'
                  | 'rate_limited'
                  | 'queue_full'
                  | 'range_too_large'
                  | 'compile_failed'
                  | 'compile_upstream_failed'
                  | 'secrets_unavailable'
                  | 'secret_missing'
                  | 'webhook_signature_missing'
                  | 'webhook_signature_invalid'
                  | 'database_unavailable'
                  | 'database_busy'
                  | 'draining'
                  | 'internal_error';
                details?: {
                  code: string;
                  message: string;
                  path: string;
                }[];
                message: string;
              };
            };
          };
        };
      };
    };
    post?: never;
    delete?: never;
    options?: never;
    head?: never;
    patch?: never;
    trace?: never;
  };
  '/secrets/{name}/versions/{version}/revoke': {
    parameters: {
      query?: never;
      header?: never;
      path?: never;
      cookie?: never;
    };
    get?: never;
    put?: never;
    post: {
      parameters: {
        query?: never;
        header?: never;
        path: {
          name: string;
          version: string;
        };
        cookie?: never;
      };
      requestBody: {
        content: {
          'application/json': Record<string, never> | null;
        };
      };
      responses: {
        /** @description Default Response */
        200: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              /** Format: date-time */
              created_at: string;
              name: string;
              revoked_at: string | null;
              /** @enum {string} */
              status: 'active' | 'revoked';
              version: number;
            };
          };
        };
        /** @description Default Response */
        400: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              error: {
                /** @enum {string} */
                code:
                  | 'unauthorized'
                  | 'forbidden'
                  | 'webhook_secret_missing'
                  | 'webhook_secret_invalid'
                  | 'not_found'
                  | 'invalid_request'
                  | 'payload_too_large'
                  | 'unsupported_media_type'
                  | 'invalid_trigger_type'
                  | 'missing_trigger_config'
                  | 'unknown_trigger_config'
                  | 'invalid_cron'
                  | 'dangling_entry'
                  | 'duplicate_node_id'
                  | 'invalid_node_type'
                  | 'missing_required_param'
                  | 'unknown_param'
                  | 'invalid_param_type'
                  | 'invalid_enum_value'
                  | 'invalid_output_schema'
                  | 'invalid_edge'
                  | 'dangling_reference'
                  | 'invalid_template'
                  | 'invalid_secret_ref'
                  | 'invalid_usage'
                  | 'invalid_input_schema'
                  | 'workflow_already_exists'
                  | 'workflow_changed'
                  | 'workflow_not_published'
                  | 'idempotency_key_reused'
                  | 'approval_already_decided'
                  | 'run_already_terminal'
                  | 'run_not_finished'
                  | 'bulk_action_active'
                  | 'bulk_count_changed'
                  | 'retention_unavailable'
                  | 'feature_disabled'
                  | 'rate_limited'
                  | 'queue_full'
                  | 'range_too_large'
                  | 'compile_failed'
                  | 'compile_upstream_failed'
                  | 'secrets_unavailable'
                  | 'secret_missing'
                  | 'webhook_signature_missing'
                  | 'webhook_signature_invalid'
                  | 'database_unavailable'
                  | 'database_busy'
                  | 'draining'
                  | 'internal_error';
                details?: {
                  code: string;
                  message: string;
                  path: string;
                }[];
                message: string;
              };
            };
          };
        };
        /** @description Default Response */
        401: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              error: {
                /** @enum {string} */
                code:
                  | 'unauthorized'
                  | 'forbidden'
                  | 'webhook_secret_missing'
                  | 'webhook_secret_invalid'
                  | 'not_found'
                  | 'invalid_request'
                  | 'payload_too_large'
                  | 'unsupported_media_type'
                  | 'invalid_trigger_type'
                  | 'missing_trigger_config'
                  | 'unknown_trigger_config'
                  | 'invalid_cron'
                  | 'dangling_entry'
                  | 'duplicate_node_id'
                  | 'invalid_node_type'
                  | 'missing_required_param'
                  | 'unknown_param'
                  | 'invalid_param_type'
                  | 'invalid_enum_value'
                  | 'invalid_output_schema'
                  | 'invalid_edge'
                  | 'dangling_reference'
                  | 'invalid_template'
                  | 'invalid_secret_ref'
                  | 'invalid_usage'
                  | 'invalid_input_schema'
                  | 'workflow_already_exists'
                  | 'workflow_changed'
                  | 'workflow_not_published'
                  | 'idempotency_key_reused'
                  | 'approval_already_decided'
                  | 'run_already_terminal'
                  | 'run_not_finished'
                  | 'bulk_action_active'
                  | 'bulk_count_changed'
                  | 'retention_unavailable'
                  | 'feature_disabled'
                  | 'rate_limited'
                  | 'queue_full'
                  | 'range_too_large'
                  | 'compile_failed'
                  | 'compile_upstream_failed'
                  | 'secrets_unavailable'
                  | 'secret_missing'
                  | 'webhook_signature_missing'
                  | 'webhook_signature_invalid'
                  | 'database_unavailable'
                  | 'database_busy'
                  | 'draining'
                  | 'internal_error';
                details?: {
                  code: string;
                  message: string;
                  path: string;
                }[];
                message: string;
              };
            };
          };
        };
        /** @description Default Response */
        403: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              error: {
                /** @enum {string} */
                code:
                  | 'unauthorized'
                  | 'forbidden'
                  | 'webhook_secret_missing'
                  | 'webhook_secret_invalid'
                  | 'not_found'
                  | 'invalid_request'
                  | 'payload_too_large'
                  | 'unsupported_media_type'
                  | 'invalid_trigger_type'
                  | 'missing_trigger_config'
                  | 'unknown_trigger_config'
                  | 'invalid_cron'
                  | 'dangling_entry'
                  | 'duplicate_node_id'
                  | 'invalid_node_type'
                  | 'missing_required_param'
                  | 'unknown_param'
                  | 'invalid_param_type'
                  | 'invalid_enum_value'
                  | 'invalid_output_schema'
                  | 'invalid_edge'
                  | 'dangling_reference'
                  | 'invalid_template'
                  | 'invalid_secret_ref'
                  | 'invalid_usage'
                  | 'invalid_input_schema'
                  | 'workflow_already_exists'
                  | 'workflow_changed'
                  | 'workflow_not_published'
                  | 'idempotency_key_reused'
                  | 'approval_already_decided'
                  | 'run_already_terminal'
                  | 'run_not_finished'
                  | 'bulk_action_active'
                  | 'bulk_count_changed'
                  | 'retention_unavailable'
                  | 'feature_disabled'
                  | 'rate_limited'
                  | 'queue_full'
                  | 'range_too_large'
                  | 'compile_failed'
                  | 'compile_upstream_failed'
                  | 'secrets_unavailable'
                  | 'secret_missing'
                  | 'webhook_signature_missing'
                  | 'webhook_signature_invalid'
                  | 'database_unavailable'
                  | 'database_busy'
                  | 'draining'
                  | 'internal_error';
                details?: {
                  code: string;
                  message: string;
                  path: string;
                }[];
                message: string;
              };
            };
          };
        };
        /** @description Default Response */
        404: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              error: {
                /** @enum {string} */
                code:
                  | 'unauthorized'
                  | 'forbidden'
                  | 'webhook_secret_missing'
                  | 'webhook_secret_invalid'
                  | 'not_found'
                  | 'invalid_request'
                  | 'payload_too_large'
                  | 'unsupported_media_type'
                  | 'invalid_trigger_type'
                  | 'missing_trigger_config'
                  | 'unknown_trigger_config'
                  | 'invalid_cron'
                  | 'dangling_entry'
                  | 'duplicate_node_id'
                  | 'invalid_node_type'
                  | 'missing_required_param'
                  | 'unknown_param'
                  | 'invalid_param_type'
                  | 'invalid_enum_value'
                  | 'invalid_output_schema'
                  | 'invalid_edge'
                  | 'dangling_reference'
                  | 'invalid_template'
                  | 'invalid_secret_ref'
                  | 'invalid_usage'
                  | 'invalid_input_schema'
                  | 'workflow_already_exists'
                  | 'workflow_changed'
                  | 'workflow_not_published'
                  | 'idempotency_key_reused'
                  | 'approval_already_decided'
                  | 'run_already_terminal'
                  | 'run_not_finished'
                  | 'bulk_action_active'
                  | 'bulk_count_changed'
                  | 'retention_unavailable'
                  | 'feature_disabled'
                  | 'rate_limited'
                  | 'queue_full'
                  | 'range_too_large'
                  | 'compile_failed'
                  | 'compile_upstream_failed'
                  | 'secrets_unavailable'
                  | 'secret_missing'
                  | 'webhook_signature_missing'
                  | 'webhook_signature_invalid'
                  | 'database_unavailable'
                  | 'database_busy'
                  | 'draining'
                  | 'internal_error';
                details?: {
                  code: string;
                  message: string;
                  path: string;
                }[];
                message: string;
              };
            };
          };
        };
        /** @description Default Response */
        413: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              error: {
                /** @enum {string} */
                code:
                  | 'unauthorized'
                  | 'forbidden'
                  | 'webhook_secret_missing'
                  | 'webhook_secret_invalid'
                  | 'not_found'
                  | 'invalid_request'
                  | 'payload_too_large'
                  | 'unsupported_media_type'
                  | 'invalid_trigger_type'
                  | 'missing_trigger_config'
                  | 'unknown_trigger_config'
                  | 'invalid_cron'
                  | 'dangling_entry'
                  | 'duplicate_node_id'
                  | 'invalid_node_type'
                  | 'missing_required_param'
                  | 'unknown_param'
                  | 'invalid_param_type'
                  | 'invalid_enum_value'
                  | 'invalid_output_schema'
                  | 'invalid_edge'
                  | 'dangling_reference'
                  | 'invalid_template'
                  | 'invalid_secret_ref'
                  | 'invalid_usage'
                  | 'invalid_input_schema'
                  | 'workflow_already_exists'
                  | 'workflow_changed'
                  | 'workflow_not_published'
                  | 'idempotency_key_reused'
                  | 'approval_already_decided'
                  | 'run_already_terminal'
                  | 'run_not_finished'
                  | 'bulk_action_active'
                  | 'bulk_count_changed'
                  | 'retention_unavailable'
                  | 'feature_disabled'
                  | 'rate_limited'
                  | 'queue_full'
                  | 'range_too_large'
                  | 'compile_failed'
                  | 'compile_upstream_failed'
                  | 'secrets_unavailable'
                  | 'secret_missing'
                  | 'webhook_signature_missing'
                  | 'webhook_signature_invalid'
                  | 'database_unavailable'
                  | 'database_busy'
                  | 'draining'
                  | 'internal_error';
                details?: {
                  code: string;
                  message: string;
                  path: string;
                }[];
                message: string;
              };
            };
          };
        };
        /** @description Default Response */
        415: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              error: {
                /** @enum {string} */
                code:
                  | 'unauthorized'
                  | 'forbidden'
                  | 'webhook_secret_missing'
                  | 'webhook_secret_invalid'
                  | 'not_found'
                  | 'invalid_request'
                  | 'payload_too_large'
                  | 'unsupported_media_type'
                  | 'invalid_trigger_type'
                  | 'missing_trigger_config'
                  | 'unknown_trigger_config'
                  | 'invalid_cron'
                  | 'dangling_entry'
                  | 'duplicate_node_id'
                  | 'invalid_node_type'
                  | 'missing_required_param'
                  | 'unknown_param'
                  | 'invalid_param_type'
                  | 'invalid_enum_value'
                  | 'invalid_output_schema'
                  | 'invalid_edge'
                  | 'dangling_reference'
                  | 'invalid_template'
                  | 'invalid_secret_ref'
                  | 'invalid_usage'
                  | 'invalid_input_schema'
                  | 'workflow_already_exists'
                  | 'workflow_changed'
                  | 'workflow_not_published'
                  | 'idempotency_key_reused'
                  | 'approval_already_decided'
                  | 'run_already_terminal'
                  | 'run_not_finished'
                  | 'bulk_action_active'
                  | 'bulk_count_changed'
                  | 'retention_unavailable'
                  | 'feature_disabled'
                  | 'rate_limited'
                  | 'queue_full'
                  | 'range_too_large'
                  | 'compile_failed'
                  | 'compile_upstream_failed'
                  | 'secrets_unavailable'
                  | 'secret_missing'
                  | 'webhook_signature_missing'
                  | 'webhook_signature_invalid'
                  | 'database_unavailable'
                  | 'database_busy'
                  | 'draining'
                  | 'internal_error';
                details?: {
                  code: string;
                  message: string;
                  path: string;
                }[];
                message: string;
              };
            };
          };
        };
        /** @description Default Response */
        500: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              error: {
                /** @enum {string} */
                code:
                  | 'unauthorized'
                  | 'forbidden'
                  | 'webhook_secret_missing'
                  | 'webhook_secret_invalid'
                  | 'not_found'
                  | 'invalid_request'
                  | 'payload_too_large'
                  | 'unsupported_media_type'
                  | 'invalid_trigger_type'
                  | 'missing_trigger_config'
                  | 'unknown_trigger_config'
                  | 'invalid_cron'
                  | 'dangling_entry'
                  | 'duplicate_node_id'
                  | 'invalid_node_type'
                  | 'missing_required_param'
                  | 'unknown_param'
                  | 'invalid_param_type'
                  | 'invalid_enum_value'
                  | 'invalid_output_schema'
                  | 'invalid_edge'
                  | 'dangling_reference'
                  | 'invalid_template'
                  | 'invalid_secret_ref'
                  | 'invalid_usage'
                  | 'invalid_input_schema'
                  | 'workflow_already_exists'
                  | 'workflow_changed'
                  | 'workflow_not_published'
                  | 'idempotency_key_reused'
                  | 'approval_already_decided'
                  | 'run_already_terminal'
                  | 'run_not_finished'
                  | 'bulk_action_active'
                  | 'bulk_count_changed'
                  | 'retention_unavailable'
                  | 'feature_disabled'
                  | 'rate_limited'
                  | 'queue_full'
                  | 'range_too_large'
                  | 'compile_failed'
                  | 'compile_upstream_failed'
                  | 'secrets_unavailable'
                  | 'secret_missing'
                  | 'webhook_signature_missing'
                  | 'webhook_signature_invalid'
                  | 'database_unavailable'
                  | 'database_busy'
                  | 'draining'
                  | 'internal_error';
                details?: {
                  code: string;
                  message: string;
                  path: string;
                }[];
                message: string;
              };
            };
          };
        };
        /** @description Default Response */
        503: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              error: {
                /** @enum {string} */
                code:
                  | 'unauthorized'
                  | 'forbidden'
                  | 'webhook_secret_missing'
                  | 'webhook_secret_invalid'
                  | 'not_found'
                  | 'invalid_request'
                  | 'payload_too_large'
                  | 'unsupported_media_type'
                  | 'invalid_trigger_type'
                  | 'missing_trigger_config'
                  | 'unknown_trigger_config'
                  | 'invalid_cron'
                  | 'dangling_entry'
                  | 'duplicate_node_id'
                  | 'invalid_node_type'
                  | 'missing_required_param'
                  | 'unknown_param'
                  | 'invalid_param_type'
                  | 'invalid_enum_value'
                  | 'invalid_output_schema'
                  | 'invalid_edge'
                  | 'dangling_reference'
                  | 'invalid_template'
                  | 'invalid_secret_ref'
                  | 'invalid_usage'
                  | 'invalid_input_schema'
                  | 'workflow_already_exists'
                  | 'workflow_changed'
                  | 'workflow_not_published'
                  | 'idempotency_key_reused'
                  | 'approval_already_decided'
                  | 'run_already_terminal'
                  | 'run_not_finished'
                  | 'bulk_action_active'
                  | 'bulk_count_changed'
                  | 'retention_unavailable'
                  | 'feature_disabled'
                  | 'rate_limited'
                  | 'queue_full'
                  | 'range_too_large'
                  | 'compile_failed'
                  | 'compile_upstream_failed'
                  | 'secrets_unavailable'
                  | 'secret_missing'
                  | 'webhook_signature_missing'
                  | 'webhook_signature_invalid'
                  | 'database_unavailable'
                  | 'database_busy'
                  | 'draining'
                  | 'internal_error';
                details?: {
                  code: string;
                  message: string;
                  path: string;
                }[];
                message: string;
              };
            };
          };
        };
      };
    };
    delete?: never;
    options?: never;
    head?: never;
    patch?: never;
    trace?: never;
  };
  '/settings/retention': {
    parameters: {
      query?: never;
      header?: never;
      path?: never;
      cookie?: never;
    };
    /** @description How many days a finished run is kept; null keeps every run. */
    get: {
      parameters: {
        query?: never;
        header?: never;
        path?: never;
        cookie?: never;
      };
      requestBody?: never;
      responses: {
        /** @description Default Response */
        200: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              /** @description Days a finished run is kept, 1 to 3650; null keeps every run */
              run_retention_days: number | null;
            };
          };
        };
        /** @description Default Response */
        400: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              error: {
                /** @enum {string} */
                code:
                  | 'unauthorized'
                  | 'forbidden'
                  | 'webhook_secret_missing'
                  | 'webhook_secret_invalid'
                  | 'not_found'
                  | 'invalid_request'
                  | 'payload_too_large'
                  | 'unsupported_media_type'
                  | 'invalid_trigger_type'
                  | 'missing_trigger_config'
                  | 'unknown_trigger_config'
                  | 'invalid_cron'
                  | 'dangling_entry'
                  | 'duplicate_node_id'
                  | 'invalid_node_type'
                  | 'missing_required_param'
                  | 'unknown_param'
                  | 'invalid_param_type'
                  | 'invalid_enum_value'
                  | 'invalid_output_schema'
                  | 'invalid_edge'
                  | 'dangling_reference'
                  | 'invalid_template'
                  | 'invalid_secret_ref'
                  | 'invalid_usage'
                  | 'invalid_input_schema'
                  | 'workflow_already_exists'
                  | 'workflow_changed'
                  | 'workflow_not_published'
                  | 'idempotency_key_reused'
                  | 'approval_already_decided'
                  | 'run_already_terminal'
                  | 'run_not_finished'
                  | 'bulk_action_active'
                  | 'bulk_count_changed'
                  | 'retention_unavailable'
                  | 'feature_disabled'
                  | 'rate_limited'
                  | 'queue_full'
                  | 'range_too_large'
                  | 'compile_failed'
                  | 'compile_upstream_failed'
                  | 'secrets_unavailable'
                  | 'secret_missing'
                  | 'webhook_signature_missing'
                  | 'webhook_signature_invalid'
                  | 'database_unavailable'
                  | 'database_busy'
                  | 'draining'
                  | 'internal_error';
                details?: {
                  code: string;
                  message: string;
                  path: string;
                }[];
                message: string;
              };
            };
          };
        };
        /** @description Default Response */
        401: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              error: {
                /** @enum {string} */
                code:
                  | 'unauthorized'
                  | 'forbidden'
                  | 'webhook_secret_missing'
                  | 'webhook_secret_invalid'
                  | 'not_found'
                  | 'invalid_request'
                  | 'payload_too_large'
                  | 'unsupported_media_type'
                  | 'invalid_trigger_type'
                  | 'missing_trigger_config'
                  | 'unknown_trigger_config'
                  | 'invalid_cron'
                  | 'dangling_entry'
                  | 'duplicate_node_id'
                  | 'invalid_node_type'
                  | 'missing_required_param'
                  | 'unknown_param'
                  | 'invalid_param_type'
                  | 'invalid_enum_value'
                  | 'invalid_output_schema'
                  | 'invalid_edge'
                  | 'dangling_reference'
                  | 'invalid_template'
                  | 'invalid_secret_ref'
                  | 'invalid_usage'
                  | 'invalid_input_schema'
                  | 'workflow_already_exists'
                  | 'workflow_changed'
                  | 'workflow_not_published'
                  | 'idempotency_key_reused'
                  | 'approval_already_decided'
                  | 'run_already_terminal'
                  | 'run_not_finished'
                  | 'bulk_action_active'
                  | 'bulk_count_changed'
                  | 'retention_unavailable'
                  | 'feature_disabled'
                  | 'rate_limited'
                  | 'queue_full'
                  | 'range_too_large'
                  | 'compile_failed'
                  | 'compile_upstream_failed'
                  | 'secrets_unavailable'
                  | 'secret_missing'
                  | 'webhook_signature_missing'
                  | 'webhook_signature_invalid'
                  | 'database_unavailable'
                  | 'database_busy'
                  | 'draining'
                  | 'internal_error';
                details?: {
                  code: string;
                  message: string;
                  path: string;
                }[];
                message: string;
              };
            };
          };
        };
        /** @description Default Response */
        403: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              error: {
                /** @enum {string} */
                code:
                  | 'unauthorized'
                  | 'forbidden'
                  | 'webhook_secret_missing'
                  | 'webhook_secret_invalid'
                  | 'not_found'
                  | 'invalid_request'
                  | 'payload_too_large'
                  | 'unsupported_media_type'
                  | 'invalid_trigger_type'
                  | 'missing_trigger_config'
                  | 'unknown_trigger_config'
                  | 'invalid_cron'
                  | 'dangling_entry'
                  | 'duplicate_node_id'
                  | 'invalid_node_type'
                  | 'missing_required_param'
                  | 'unknown_param'
                  | 'invalid_param_type'
                  | 'invalid_enum_value'
                  | 'invalid_output_schema'
                  | 'invalid_edge'
                  | 'dangling_reference'
                  | 'invalid_template'
                  | 'invalid_secret_ref'
                  | 'invalid_usage'
                  | 'invalid_input_schema'
                  | 'workflow_already_exists'
                  | 'workflow_changed'
                  | 'workflow_not_published'
                  | 'idempotency_key_reused'
                  | 'approval_already_decided'
                  | 'run_already_terminal'
                  | 'run_not_finished'
                  | 'bulk_action_active'
                  | 'bulk_count_changed'
                  | 'retention_unavailable'
                  | 'feature_disabled'
                  | 'rate_limited'
                  | 'queue_full'
                  | 'range_too_large'
                  | 'compile_failed'
                  | 'compile_upstream_failed'
                  | 'secrets_unavailable'
                  | 'secret_missing'
                  | 'webhook_signature_missing'
                  | 'webhook_signature_invalid'
                  | 'database_unavailable'
                  | 'database_busy'
                  | 'draining'
                  | 'internal_error';
                details?: {
                  code: string;
                  message: string;
                  path: string;
                }[];
                message: string;
              };
            };
          };
        };
        /** @description Default Response */
        413: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              error: {
                /** @enum {string} */
                code:
                  | 'unauthorized'
                  | 'forbidden'
                  | 'webhook_secret_missing'
                  | 'webhook_secret_invalid'
                  | 'not_found'
                  | 'invalid_request'
                  | 'payload_too_large'
                  | 'unsupported_media_type'
                  | 'invalid_trigger_type'
                  | 'missing_trigger_config'
                  | 'unknown_trigger_config'
                  | 'invalid_cron'
                  | 'dangling_entry'
                  | 'duplicate_node_id'
                  | 'invalid_node_type'
                  | 'missing_required_param'
                  | 'unknown_param'
                  | 'invalid_param_type'
                  | 'invalid_enum_value'
                  | 'invalid_output_schema'
                  | 'invalid_edge'
                  | 'dangling_reference'
                  | 'invalid_template'
                  | 'invalid_secret_ref'
                  | 'invalid_usage'
                  | 'invalid_input_schema'
                  | 'workflow_already_exists'
                  | 'workflow_changed'
                  | 'workflow_not_published'
                  | 'idempotency_key_reused'
                  | 'approval_already_decided'
                  | 'run_already_terminal'
                  | 'run_not_finished'
                  | 'bulk_action_active'
                  | 'bulk_count_changed'
                  | 'retention_unavailable'
                  | 'feature_disabled'
                  | 'rate_limited'
                  | 'queue_full'
                  | 'range_too_large'
                  | 'compile_failed'
                  | 'compile_upstream_failed'
                  | 'secrets_unavailable'
                  | 'secret_missing'
                  | 'webhook_signature_missing'
                  | 'webhook_signature_invalid'
                  | 'database_unavailable'
                  | 'database_busy'
                  | 'draining'
                  | 'internal_error';
                details?: {
                  code: string;
                  message: string;
                  path: string;
                }[];
                message: string;
              };
            };
          };
        };
        /** @description Default Response */
        415: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              error: {
                /** @enum {string} */
                code:
                  | 'unauthorized'
                  | 'forbidden'
                  | 'webhook_secret_missing'
                  | 'webhook_secret_invalid'
                  | 'not_found'
                  | 'invalid_request'
                  | 'payload_too_large'
                  | 'unsupported_media_type'
                  | 'invalid_trigger_type'
                  | 'missing_trigger_config'
                  | 'unknown_trigger_config'
                  | 'invalid_cron'
                  | 'dangling_entry'
                  | 'duplicate_node_id'
                  | 'invalid_node_type'
                  | 'missing_required_param'
                  | 'unknown_param'
                  | 'invalid_param_type'
                  | 'invalid_enum_value'
                  | 'invalid_output_schema'
                  | 'invalid_edge'
                  | 'dangling_reference'
                  | 'invalid_template'
                  | 'invalid_secret_ref'
                  | 'invalid_usage'
                  | 'invalid_input_schema'
                  | 'workflow_already_exists'
                  | 'workflow_changed'
                  | 'workflow_not_published'
                  | 'idempotency_key_reused'
                  | 'approval_already_decided'
                  | 'run_already_terminal'
                  | 'run_not_finished'
                  | 'bulk_action_active'
                  | 'bulk_count_changed'
                  | 'retention_unavailable'
                  | 'feature_disabled'
                  | 'rate_limited'
                  | 'queue_full'
                  | 'range_too_large'
                  | 'compile_failed'
                  | 'compile_upstream_failed'
                  | 'secrets_unavailable'
                  | 'secret_missing'
                  | 'webhook_signature_missing'
                  | 'webhook_signature_invalid'
                  | 'database_unavailable'
                  | 'database_busy'
                  | 'draining'
                  | 'internal_error';
                details?: {
                  code: string;
                  message: string;
                  path: string;
                }[];
                message: string;
              };
            };
          };
        };
        /** @description Default Response */
        429: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              error: {
                /** @enum {string} */
                code:
                  | 'unauthorized'
                  | 'forbidden'
                  | 'webhook_secret_missing'
                  | 'webhook_secret_invalid'
                  | 'not_found'
                  | 'invalid_request'
                  | 'payload_too_large'
                  | 'unsupported_media_type'
                  | 'invalid_trigger_type'
                  | 'missing_trigger_config'
                  | 'unknown_trigger_config'
                  | 'invalid_cron'
                  | 'dangling_entry'
                  | 'duplicate_node_id'
                  | 'invalid_node_type'
                  | 'missing_required_param'
                  | 'unknown_param'
                  | 'invalid_param_type'
                  | 'invalid_enum_value'
                  | 'invalid_output_schema'
                  | 'invalid_edge'
                  | 'dangling_reference'
                  | 'invalid_template'
                  | 'invalid_secret_ref'
                  | 'invalid_usage'
                  | 'invalid_input_schema'
                  | 'workflow_already_exists'
                  | 'workflow_changed'
                  | 'workflow_not_published'
                  | 'idempotency_key_reused'
                  | 'approval_already_decided'
                  | 'run_already_terminal'
                  | 'run_not_finished'
                  | 'bulk_action_active'
                  | 'bulk_count_changed'
                  | 'retention_unavailable'
                  | 'feature_disabled'
                  | 'rate_limited'
                  | 'queue_full'
                  | 'range_too_large'
                  | 'compile_failed'
                  | 'compile_upstream_failed'
                  | 'secrets_unavailable'
                  | 'secret_missing'
                  | 'webhook_signature_missing'
                  | 'webhook_signature_invalid'
                  | 'database_unavailable'
                  | 'database_busy'
                  | 'draining'
                  | 'internal_error';
                details?: {
                  code: string;
                  message: string;
                  path: string;
                }[];
                message: string;
              };
            };
          };
        };
        /** @description Default Response */
        500: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              error: {
                /** @enum {string} */
                code:
                  | 'unauthorized'
                  | 'forbidden'
                  | 'webhook_secret_missing'
                  | 'webhook_secret_invalid'
                  | 'not_found'
                  | 'invalid_request'
                  | 'payload_too_large'
                  | 'unsupported_media_type'
                  | 'invalid_trigger_type'
                  | 'missing_trigger_config'
                  | 'unknown_trigger_config'
                  | 'invalid_cron'
                  | 'dangling_entry'
                  | 'duplicate_node_id'
                  | 'invalid_node_type'
                  | 'missing_required_param'
                  | 'unknown_param'
                  | 'invalid_param_type'
                  | 'invalid_enum_value'
                  | 'invalid_output_schema'
                  | 'invalid_edge'
                  | 'dangling_reference'
                  | 'invalid_template'
                  | 'invalid_secret_ref'
                  | 'invalid_usage'
                  | 'invalid_input_schema'
                  | 'workflow_already_exists'
                  | 'workflow_changed'
                  | 'workflow_not_published'
                  | 'idempotency_key_reused'
                  | 'approval_already_decided'
                  | 'run_already_terminal'
                  | 'run_not_finished'
                  | 'bulk_action_active'
                  | 'bulk_count_changed'
                  | 'retention_unavailable'
                  | 'feature_disabled'
                  | 'rate_limited'
                  | 'queue_full'
                  | 'range_too_large'
                  | 'compile_failed'
                  | 'compile_upstream_failed'
                  | 'secrets_unavailable'
                  | 'secret_missing'
                  | 'webhook_signature_missing'
                  | 'webhook_signature_invalid'
                  | 'database_unavailable'
                  | 'database_busy'
                  | 'draining'
                  | 'internal_error';
                details?: {
                  code: string;
                  message: string;
                  path: string;
                }[];
                message: string;
              };
            };
          };
        };
        /** @description Default Response */
        503: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              error: {
                /** @enum {string} */
                code:
                  | 'unauthorized'
                  | 'forbidden'
                  | 'webhook_secret_missing'
                  | 'webhook_secret_invalid'
                  | 'not_found'
                  | 'invalid_request'
                  | 'payload_too_large'
                  | 'unsupported_media_type'
                  | 'invalid_trigger_type'
                  | 'missing_trigger_config'
                  | 'unknown_trigger_config'
                  | 'invalid_cron'
                  | 'dangling_entry'
                  | 'duplicate_node_id'
                  | 'invalid_node_type'
                  | 'missing_required_param'
                  | 'unknown_param'
                  | 'invalid_param_type'
                  | 'invalid_enum_value'
                  | 'invalid_output_schema'
                  | 'invalid_edge'
                  | 'dangling_reference'
                  | 'invalid_template'
                  | 'invalid_secret_ref'
                  | 'invalid_usage'
                  | 'invalid_input_schema'
                  | 'workflow_already_exists'
                  | 'workflow_changed'
                  | 'workflow_not_published'
                  | 'idempotency_key_reused'
                  | 'approval_already_decided'
                  | 'run_already_terminal'
                  | 'run_not_finished'
                  | 'bulk_action_active'
                  | 'bulk_count_changed'
                  | 'retention_unavailable'
                  | 'feature_disabled'
                  | 'rate_limited'
                  | 'queue_full'
                  | 'range_too_large'
                  | 'compile_failed'
                  | 'compile_upstream_failed'
                  | 'secrets_unavailable'
                  | 'secret_missing'
                  | 'webhook_signature_missing'
                  | 'webhook_signature_invalid'
                  | 'database_unavailable'
                  | 'database_busy'
                  | 'draining'
                  | 'internal_error';
                details?: {
                  code: string;
                  message: string;
                  path: string;
                }[];
                message: string;
              };
            };
          };
        };
      };
    };
    /** @description Sets how many days a finished run is kept. Older finished runs are deleted, with their steps and approvals, by the next retention pass; this cannot be undone. */
    put: {
      parameters: {
        query?: never;
        header?: never;
        path?: never;
        cookie?: never;
      };
      requestBody: {
        content: {
          'application/json': {
            /** @description Days a finished run is kept, 1 to 3650; null keeps every run */
            run_retention_days: number | null;
          };
        };
      };
      responses: {
        /** @description Default Response */
        200: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              /** @description Days a finished run is kept, 1 to 3650; null keeps every run */
              run_retention_days: number | null;
            };
          };
        };
        /** @description Default Response */
        400: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              error: {
                /** @enum {string} */
                code:
                  | 'unauthorized'
                  | 'forbidden'
                  | 'webhook_secret_missing'
                  | 'webhook_secret_invalid'
                  | 'not_found'
                  | 'invalid_request'
                  | 'payload_too_large'
                  | 'unsupported_media_type'
                  | 'invalid_trigger_type'
                  | 'missing_trigger_config'
                  | 'unknown_trigger_config'
                  | 'invalid_cron'
                  | 'dangling_entry'
                  | 'duplicate_node_id'
                  | 'invalid_node_type'
                  | 'missing_required_param'
                  | 'unknown_param'
                  | 'invalid_param_type'
                  | 'invalid_enum_value'
                  | 'invalid_output_schema'
                  | 'invalid_edge'
                  | 'dangling_reference'
                  | 'invalid_template'
                  | 'invalid_secret_ref'
                  | 'invalid_usage'
                  | 'invalid_input_schema'
                  | 'workflow_already_exists'
                  | 'workflow_changed'
                  | 'workflow_not_published'
                  | 'idempotency_key_reused'
                  | 'approval_already_decided'
                  | 'run_already_terminal'
                  | 'run_not_finished'
                  | 'bulk_action_active'
                  | 'bulk_count_changed'
                  | 'retention_unavailable'
                  | 'feature_disabled'
                  | 'rate_limited'
                  | 'queue_full'
                  | 'range_too_large'
                  | 'compile_failed'
                  | 'compile_upstream_failed'
                  | 'secrets_unavailable'
                  | 'secret_missing'
                  | 'webhook_signature_missing'
                  | 'webhook_signature_invalid'
                  | 'database_unavailable'
                  | 'database_busy'
                  | 'draining'
                  | 'internal_error';
                details?: {
                  code: string;
                  message: string;
                  path: string;
                }[];
                message: string;
              };
            };
          };
        };
        /** @description Default Response */
        401: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              error: {
                /** @enum {string} */
                code:
                  | 'unauthorized'
                  | 'forbidden'
                  | 'webhook_secret_missing'
                  | 'webhook_secret_invalid'
                  | 'not_found'
                  | 'invalid_request'
                  | 'payload_too_large'
                  | 'unsupported_media_type'
                  | 'invalid_trigger_type'
                  | 'missing_trigger_config'
                  | 'unknown_trigger_config'
                  | 'invalid_cron'
                  | 'dangling_entry'
                  | 'duplicate_node_id'
                  | 'invalid_node_type'
                  | 'missing_required_param'
                  | 'unknown_param'
                  | 'invalid_param_type'
                  | 'invalid_enum_value'
                  | 'invalid_output_schema'
                  | 'invalid_edge'
                  | 'dangling_reference'
                  | 'invalid_template'
                  | 'invalid_secret_ref'
                  | 'invalid_usage'
                  | 'invalid_input_schema'
                  | 'workflow_already_exists'
                  | 'workflow_changed'
                  | 'workflow_not_published'
                  | 'idempotency_key_reused'
                  | 'approval_already_decided'
                  | 'run_already_terminal'
                  | 'run_not_finished'
                  | 'bulk_action_active'
                  | 'bulk_count_changed'
                  | 'retention_unavailable'
                  | 'feature_disabled'
                  | 'rate_limited'
                  | 'queue_full'
                  | 'range_too_large'
                  | 'compile_failed'
                  | 'compile_upstream_failed'
                  | 'secrets_unavailable'
                  | 'secret_missing'
                  | 'webhook_signature_missing'
                  | 'webhook_signature_invalid'
                  | 'database_unavailable'
                  | 'database_busy'
                  | 'draining'
                  | 'internal_error';
                details?: {
                  code: string;
                  message: string;
                  path: string;
                }[];
                message: string;
              };
            };
          };
        };
        /** @description Default Response */
        403: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              error: {
                /** @enum {string} */
                code:
                  | 'unauthorized'
                  | 'forbidden'
                  | 'webhook_secret_missing'
                  | 'webhook_secret_invalid'
                  | 'not_found'
                  | 'invalid_request'
                  | 'payload_too_large'
                  | 'unsupported_media_type'
                  | 'invalid_trigger_type'
                  | 'missing_trigger_config'
                  | 'unknown_trigger_config'
                  | 'invalid_cron'
                  | 'dangling_entry'
                  | 'duplicate_node_id'
                  | 'invalid_node_type'
                  | 'missing_required_param'
                  | 'unknown_param'
                  | 'invalid_param_type'
                  | 'invalid_enum_value'
                  | 'invalid_output_schema'
                  | 'invalid_edge'
                  | 'dangling_reference'
                  | 'invalid_template'
                  | 'invalid_secret_ref'
                  | 'invalid_usage'
                  | 'invalid_input_schema'
                  | 'workflow_already_exists'
                  | 'workflow_changed'
                  | 'workflow_not_published'
                  | 'idempotency_key_reused'
                  | 'approval_already_decided'
                  | 'run_already_terminal'
                  | 'run_not_finished'
                  | 'bulk_action_active'
                  | 'bulk_count_changed'
                  | 'retention_unavailable'
                  | 'feature_disabled'
                  | 'rate_limited'
                  | 'queue_full'
                  | 'range_too_large'
                  | 'compile_failed'
                  | 'compile_upstream_failed'
                  | 'secrets_unavailable'
                  | 'secret_missing'
                  | 'webhook_signature_missing'
                  | 'webhook_signature_invalid'
                  | 'database_unavailable'
                  | 'database_busy'
                  | 'draining'
                  | 'internal_error';
                details?: {
                  code: string;
                  message: string;
                  path: string;
                }[];
                message: string;
              };
            };
          };
        };
        /** @description Default Response */
        413: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              error: {
                /** @enum {string} */
                code:
                  | 'unauthorized'
                  | 'forbidden'
                  | 'webhook_secret_missing'
                  | 'webhook_secret_invalid'
                  | 'not_found'
                  | 'invalid_request'
                  | 'payload_too_large'
                  | 'unsupported_media_type'
                  | 'invalid_trigger_type'
                  | 'missing_trigger_config'
                  | 'unknown_trigger_config'
                  | 'invalid_cron'
                  | 'dangling_entry'
                  | 'duplicate_node_id'
                  | 'invalid_node_type'
                  | 'missing_required_param'
                  | 'unknown_param'
                  | 'invalid_param_type'
                  | 'invalid_enum_value'
                  | 'invalid_output_schema'
                  | 'invalid_edge'
                  | 'dangling_reference'
                  | 'invalid_template'
                  | 'invalid_secret_ref'
                  | 'invalid_usage'
                  | 'invalid_input_schema'
                  | 'workflow_already_exists'
                  | 'workflow_changed'
                  | 'workflow_not_published'
                  | 'idempotency_key_reused'
                  | 'approval_already_decided'
                  | 'run_already_terminal'
                  | 'run_not_finished'
                  | 'bulk_action_active'
                  | 'bulk_count_changed'
                  | 'retention_unavailable'
                  | 'feature_disabled'
                  | 'rate_limited'
                  | 'queue_full'
                  | 'range_too_large'
                  | 'compile_failed'
                  | 'compile_upstream_failed'
                  | 'secrets_unavailable'
                  | 'secret_missing'
                  | 'webhook_signature_missing'
                  | 'webhook_signature_invalid'
                  | 'database_unavailable'
                  | 'database_busy'
                  | 'draining'
                  | 'internal_error';
                details?: {
                  code: string;
                  message: string;
                  path: string;
                }[];
                message: string;
              };
            };
          };
        };
        /** @description Default Response */
        415: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              error: {
                /** @enum {string} */
                code:
                  | 'unauthorized'
                  | 'forbidden'
                  | 'webhook_secret_missing'
                  | 'webhook_secret_invalid'
                  | 'not_found'
                  | 'invalid_request'
                  | 'payload_too_large'
                  | 'unsupported_media_type'
                  | 'invalid_trigger_type'
                  | 'missing_trigger_config'
                  | 'unknown_trigger_config'
                  | 'invalid_cron'
                  | 'dangling_entry'
                  | 'duplicate_node_id'
                  | 'invalid_node_type'
                  | 'missing_required_param'
                  | 'unknown_param'
                  | 'invalid_param_type'
                  | 'invalid_enum_value'
                  | 'invalid_output_schema'
                  | 'invalid_edge'
                  | 'dangling_reference'
                  | 'invalid_template'
                  | 'invalid_secret_ref'
                  | 'invalid_usage'
                  | 'invalid_input_schema'
                  | 'workflow_already_exists'
                  | 'workflow_changed'
                  | 'workflow_not_published'
                  | 'idempotency_key_reused'
                  | 'approval_already_decided'
                  | 'run_already_terminal'
                  | 'run_not_finished'
                  | 'bulk_action_active'
                  | 'bulk_count_changed'
                  | 'retention_unavailable'
                  | 'feature_disabled'
                  | 'rate_limited'
                  | 'queue_full'
                  | 'range_too_large'
                  | 'compile_failed'
                  | 'compile_upstream_failed'
                  | 'secrets_unavailable'
                  | 'secret_missing'
                  | 'webhook_signature_missing'
                  | 'webhook_signature_invalid'
                  | 'database_unavailable'
                  | 'database_busy'
                  | 'draining'
                  | 'internal_error';
                details?: {
                  code: string;
                  message: string;
                  path: string;
                }[];
                message: string;
              };
            };
          };
        };
        /** @description Default Response */
        429: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              error: {
                /** @enum {string} */
                code:
                  | 'unauthorized'
                  | 'forbidden'
                  | 'webhook_secret_missing'
                  | 'webhook_secret_invalid'
                  | 'not_found'
                  | 'invalid_request'
                  | 'payload_too_large'
                  | 'unsupported_media_type'
                  | 'invalid_trigger_type'
                  | 'missing_trigger_config'
                  | 'unknown_trigger_config'
                  | 'invalid_cron'
                  | 'dangling_entry'
                  | 'duplicate_node_id'
                  | 'invalid_node_type'
                  | 'missing_required_param'
                  | 'unknown_param'
                  | 'invalid_param_type'
                  | 'invalid_enum_value'
                  | 'invalid_output_schema'
                  | 'invalid_edge'
                  | 'dangling_reference'
                  | 'invalid_template'
                  | 'invalid_secret_ref'
                  | 'invalid_usage'
                  | 'invalid_input_schema'
                  | 'workflow_already_exists'
                  | 'workflow_changed'
                  | 'workflow_not_published'
                  | 'idempotency_key_reused'
                  | 'approval_already_decided'
                  | 'run_already_terminal'
                  | 'run_not_finished'
                  | 'bulk_action_active'
                  | 'bulk_count_changed'
                  | 'retention_unavailable'
                  | 'feature_disabled'
                  | 'rate_limited'
                  | 'queue_full'
                  | 'range_too_large'
                  | 'compile_failed'
                  | 'compile_upstream_failed'
                  | 'secrets_unavailable'
                  | 'secret_missing'
                  | 'webhook_signature_missing'
                  | 'webhook_signature_invalid'
                  | 'database_unavailable'
                  | 'database_busy'
                  | 'draining'
                  | 'internal_error';
                details?: {
                  code: string;
                  message: string;
                  path: string;
                }[];
                message: string;
              };
            };
          };
        };
        /** @description Default Response */
        500: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              error: {
                /** @enum {string} */
                code:
                  | 'unauthorized'
                  | 'forbidden'
                  | 'webhook_secret_missing'
                  | 'webhook_secret_invalid'
                  | 'not_found'
                  | 'invalid_request'
                  | 'payload_too_large'
                  | 'unsupported_media_type'
                  | 'invalid_trigger_type'
                  | 'missing_trigger_config'
                  | 'unknown_trigger_config'
                  | 'invalid_cron'
                  | 'dangling_entry'
                  | 'duplicate_node_id'
                  | 'invalid_node_type'
                  | 'missing_required_param'
                  | 'unknown_param'
                  | 'invalid_param_type'
                  | 'invalid_enum_value'
                  | 'invalid_output_schema'
                  | 'invalid_edge'
                  | 'dangling_reference'
                  | 'invalid_template'
                  | 'invalid_secret_ref'
                  | 'invalid_usage'
                  | 'invalid_input_schema'
                  | 'workflow_already_exists'
                  | 'workflow_changed'
                  | 'workflow_not_published'
                  | 'idempotency_key_reused'
                  | 'approval_already_decided'
                  | 'run_already_terminal'
                  | 'run_not_finished'
                  | 'bulk_action_active'
                  | 'bulk_count_changed'
                  | 'retention_unavailable'
                  | 'feature_disabled'
                  | 'rate_limited'
                  | 'queue_full'
                  | 'range_too_large'
                  | 'compile_failed'
                  | 'compile_upstream_failed'
                  | 'secrets_unavailable'
                  | 'secret_missing'
                  | 'webhook_signature_missing'
                  | 'webhook_signature_invalid'
                  | 'database_unavailable'
                  | 'database_busy'
                  | 'draining'
                  | 'internal_error';
                details?: {
                  code: string;
                  message: string;
                  path: string;
                }[];
                message: string;
              };
            };
          };
        };
        /** @description Default Response */
        503: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              error: {
                /** @enum {string} */
                code:
                  | 'unauthorized'
                  | 'forbidden'
                  | 'webhook_secret_missing'
                  | 'webhook_secret_invalid'
                  | 'not_found'
                  | 'invalid_request'
                  | 'payload_too_large'
                  | 'unsupported_media_type'
                  | 'invalid_trigger_type'
                  | 'missing_trigger_config'
                  | 'unknown_trigger_config'
                  | 'invalid_cron'
                  | 'dangling_entry'
                  | 'duplicate_node_id'
                  | 'invalid_node_type'
                  | 'missing_required_param'
                  | 'unknown_param'
                  | 'invalid_param_type'
                  | 'invalid_enum_value'
                  | 'invalid_output_schema'
                  | 'invalid_edge'
                  | 'dangling_reference'
                  | 'invalid_template'
                  | 'invalid_secret_ref'
                  | 'invalid_usage'
                  | 'invalid_input_schema'
                  | 'workflow_already_exists'
                  | 'workflow_changed'
                  | 'workflow_not_published'
                  | 'idempotency_key_reused'
                  | 'approval_already_decided'
                  | 'run_already_terminal'
                  | 'run_not_finished'
                  | 'bulk_action_active'
                  | 'bulk_count_changed'
                  | 'retention_unavailable'
                  | 'feature_disabled'
                  | 'rate_limited'
                  | 'queue_full'
                  | 'range_too_large'
                  | 'compile_failed'
                  | 'compile_upstream_failed'
                  | 'secrets_unavailable'
                  | 'secret_missing'
                  | 'webhook_signature_missing'
                  | 'webhook_signature_invalid'
                  | 'database_unavailable'
                  | 'database_busy'
                  | 'draining'
                  | 'internal_error';
                details?: {
                  code: string;
                  message: string;
                  path: string;
                }[];
                message: string;
              };
            };
          };
        };
      };
    };
    post?: never;
    delete?: never;
    options?: never;
    head?: never;
    patch?: never;
    trace?: never;
  };
  '/stats': {
    parameters: {
      query?: never;
      header?: never;
      path?: never;
      cookie?: never;
    };
    /** @description Counts, success rate, duration percentiles, AI tokens and a bucketed series for runs created in [from, to), at most 31 days; read-only SQL. */
    get: {
      parameters: {
        query?: {
          /** @description Series bucket size; default hour */
          bucket?: 'hour' | 'day';
          /** @description Window start, inclusive; default 24 hours before to */
          from?: string & (unknown & unknown);
          /** @description Window end, exclusive; default now */
          to?: string & (unknown & unknown);
        };
        header?: never;
        path?: never;
        cookie?: never;
      };
      requestBody?: never;
      responses: {
        /** @description Default Response */
        200: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              ai_tokens_used: number;
              approvals_pending: number;
              /** @enum {string} */
              bucket: 'hour' | 'day';
              duration_ms: {
                p50: number | null;
                p95: number | null;
              };
              /** Format: date-time */
              from: string;
              runs: {
                by_status: {
                  cancelled: number;
                  failed: number;
                  queued: number;
                  running: number;
                  succeeded: number;
                  waiting_approval: number;
                };
                by_trigger: {
                  manual: number;
                  webhook: number;
                };
                total: number;
              };
              series: {
                by_status: {
                  cancelled: number;
                  failed: number;
                  queued: number;
                  running: number;
                  succeeded: number;
                  waiting_approval: number;
                };
                /** Format: date-time */
                start: string;
              }[];
              success_rate: number | null;
              /** Format: date-time */
              to: string;
            };
          };
        };
        /** @description Default Response */
        400: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              error: {
                /** @enum {string} */
                code:
                  | 'unauthorized'
                  | 'forbidden'
                  | 'webhook_secret_missing'
                  | 'webhook_secret_invalid'
                  | 'not_found'
                  | 'invalid_request'
                  | 'payload_too_large'
                  | 'unsupported_media_type'
                  | 'invalid_trigger_type'
                  | 'missing_trigger_config'
                  | 'unknown_trigger_config'
                  | 'invalid_cron'
                  | 'dangling_entry'
                  | 'duplicate_node_id'
                  | 'invalid_node_type'
                  | 'missing_required_param'
                  | 'unknown_param'
                  | 'invalid_param_type'
                  | 'invalid_enum_value'
                  | 'invalid_output_schema'
                  | 'invalid_edge'
                  | 'dangling_reference'
                  | 'invalid_template'
                  | 'invalid_secret_ref'
                  | 'invalid_usage'
                  | 'invalid_input_schema'
                  | 'workflow_already_exists'
                  | 'workflow_changed'
                  | 'workflow_not_published'
                  | 'idempotency_key_reused'
                  | 'approval_already_decided'
                  | 'run_already_terminal'
                  | 'run_not_finished'
                  | 'bulk_action_active'
                  | 'bulk_count_changed'
                  | 'retention_unavailable'
                  | 'feature_disabled'
                  | 'rate_limited'
                  | 'queue_full'
                  | 'range_too_large'
                  | 'compile_failed'
                  | 'compile_upstream_failed'
                  | 'secrets_unavailable'
                  | 'secret_missing'
                  | 'webhook_signature_missing'
                  | 'webhook_signature_invalid'
                  | 'database_unavailable'
                  | 'database_busy'
                  | 'draining'
                  | 'internal_error';
                details?: {
                  code: string;
                  message: string;
                  path: string;
                }[];
                message: string;
              };
            };
          };
        };
        /** @description Default Response */
        401: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              error: {
                /** @enum {string} */
                code:
                  | 'unauthorized'
                  | 'forbidden'
                  | 'webhook_secret_missing'
                  | 'webhook_secret_invalid'
                  | 'not_found'
                  | 'invalid_request'
                  | 'payload_too_large'
                  | 'unsupported_media_type'
                  | 'invalid_trigger_type'
                  | 'missing_trigger_config'
                  | 'unknown_trigger_config'
                  | 'invalid_cron'
                  | 'dangling_entry'
                  | 'duplicate_node_id'
                  | 'invalid_node_type'
                  | 'missing_required_param'
                  | 'unknown_param'
                  | 'invalid_param_type'
                  | 'invalid_enum_value'
                  | 'invalid_output_schema'
                  | 'invalid_edge'
                  | 'dangling_reference'
                  | 'invalid_template'
                  | 'invalid_secret_ref'
                  | 'invalid_usage'
                  | 'invalid_input_schema'
                  | 'workflow_already_exists'
                  | 'workflow_changed'
                  | 'workflow_not_published'
                  | 'idempotency_key_reused'
                  | 'approval_already_decided'
                  | 'run_already_terminal'
                  | 'run_not_finished'
                  | 'bulk_action_active'
                  | 'bulk_count_changed'
                  | 'retention_unavailable'
                  | 'feature_disabled'
                  | 'rate_limited'
                  | 'queue_full'
                  | 'range_too_large'
                  | 'compile_failed'
                  | 'compile_upstream_failed'
                  | 'secrets_unavailable'
                  | 'secret_missing'
                  | 'webhook_signature_missing'
                  | 'webhook_signature_invalid'
                  | 'database_unavailable'
                  | 'database_busy'
                  | 'draining'
                  | 'internal_error';
                details?: {
                  code: string;
                  message: string;
                  path: string;
                }[];
                message: string;
              };
            };
          };
        };
        /** @description Default Response */
        500: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              error: {
                /** @enum {string} */
                code:
                  | 'unauthorized'
                  | 'forbidden'
                  | 'webhook_secret_missing'
                  | 'webhook_secret_invalid'
                  | 'not_found'
                  | 'invalid_request'
                  | 'payload_too_large'
                  | 'unsupported_media_type'
                  | 'invalid_trigger_type'
                  | 'missing_trigger_config'
                  | 'unknown_trigger_config'
                  | 'invalid_cron'
                  | 'dangling_entry'
                  | 'duplicate_node_id'
                  | 'invalid_node_type'
                  | 'missing_required_param'
                  | 'unknown_param'
                  | 'invalid_param_type'
                  | 'invalid_enum_value'
                  | 'invalid_output_schema'
                  | 'invalid_edge'
                  | 'dangling_reference'
                  | 'invalid_template'
                  | 'invalid_secret_ref'
                  | 'invalid_usage'
                  | 'invalid_input_schema'
                  | 'workflow_already_exists'
                  | 'workflow_changed'
                  | 'workflow_not_published'
                  | 'idempotency_key_reused'
                  | 'approval_already_decided'
                  | 'run_already_terminal'
                  | 'run_not_finished'
                  | 'bulk_action_active'
                  | 'bulk_count_changed'
                  | 'retention_unavailable'
                  | 'feature_disabled'
                  | 'rate_limited'
                  | 'queue_full'
                  | 'range_too_large'
                  | 'compile_failed'
                  | 'compile_upstream_failed'
                  | 'secrets_unavailable'
                  | 'secret_missing'
                  | 'webhook_signature_missing'
                  | 'webhook_signature_invalid'
                  | 'database_unavailable'
                  | 'database_busy'
                  | 'draining'
                  | 'internal_error';
                details?: {
                  code: string;
                  message: string;
                  path: string;
                }[];
                message: string;
              };
            };
          };
        };
        /** @description Default Response */
        503: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              error: {
                /** @enum {string} */
                code:
                  | 'unauthorized'
                  | 'forbidden'
                  | 'webhook_secret_missing'
                  | 'webhook_secret_invalid'
                  | 'not_found'
                  | 'invalid_request'
                  | 'payload_too_large'
                  | 'unsupported_media_type'
                  | 'invalid_trigger_type'
                  | 'missing_trigger_config'
                  | 'unknown_trigger_config'
                  | 'invalid_cron'
                  | 'dangling_entry'
                  | 'duplicate_node_id'
                  | 'invalid_node_type'
                  | 'missing_required_param'
                  | 'unknown_param'
                  | 'invalid_param_type'
                  | 'invalid_enum_value'
                  | 'invalid_output_schema'
                  | 'invalid_edge'
                  | 'dangling_reference'
                  | 'invalid_template'
                  | 'invalid_secret_ref'
                  | 'invalid_usage'
                  | 'invalid_input_schema'
                  | 'workflow_already_exists'
                  | 'workflow_changed'
                  | 'workflow_not_published'
                  | 'idempotency_key_reused'
                  | 'approval_already_decided'
                  | 'run_already_terminal'
                  | 'run_not_finished'
                  | 'bulk_action_active'
                  | 'bulk_count_changed'
                  | 'retention_unavailable'
                  | 'feature_disabled'
                  | 'rate_limited'
                  | 'queue_full'
                  | 'range_too_large'
                  | 'compile_failed'
                  | 'compile_upstream_failed'
                  | 'secrets_unavailable'
                  | 'secret_missing'
                  | 'webhook_signature_missing'
                  | 'webhook_signature_invalid'
                  | 'database_unavailable'
                  | 'database_busy'
                  | 'draining'
                  | 'internal_error';
                details?: {
                  code: string;
                  message: string;
                  path: string;
                }[];
                message: string;
              };
            };
          };
        };
      };
    };
    put?: never;
    post?: never;
    delete?: never;
    options?: never;
    head?: never;
    patch?: never;
    trace?: never;
  };
  '/stats/workflows': {
    parameters: {
      query?: never;
      header?: never;
      path?: never;
      cookie?: never;
    };
    /** @description Per workflow with a run created in [from, to), at most 31 days: counts by status, success rate, duration percentiles and the newest run; read-only SQL. */
    get: {
      parameters: {
        query?: {
          /** @description Window start, inclusive; default 24 hours before to */
          from?: string & (unknown & unknown);
          /** @description Window end, exclusive; default now */
          to?: string & (unknown & unknown);
          /** @description Only this workflow; default every workflow with a run in the window */
          workflowId?: string;
        };
        header?: never;
        path?: never;
        cookie?: never;
      };
      requestBody?: never;
      responses: {
        /** @description Default Response */
        200: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              /** Format: date-time */
              from: string;
              /** Format: date-time */
              to: string;
              workflows: {
                duration_ms: {
                  p50: number | null;
                  p95: number | null;
                };
                /** Format: date-time */
                last_run_at: string;
                runs: {
                  by_status: {
                    cancelled: number;
                    failed: number;
                    queued: number;
                    running: number;
                    succeeded: number;
                    waiting_approval: number;
                  };
                  total: number;
                };
                success_rate: number | null;
                workflow_id: string;
              }[];
            };
          };
        };
        /** @description Default Response */
        400: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              error: {
                /** @enum {string} */
                code:
                  | 'unauthorized'
                  | 'forbidden'
                  | 'webhook_secret_missing'
                  | 'webhook_secret_invalid'
                  | 'not_found'
                  | 'invalid_request'
                  | 'payload_too_large'
                  | 'unsupported_media_type'
                  | 'invalid_trigger_type'
                  | 'missing_trigger_config'
                  | 'unknown_trigger_config'
                  | 'invalid_cron'
                  | 'dangling_entry'
                  | 'duplicate_node_id'
                  | 'invalid_node_type'
                  | 'missing_required_param'
                  | 'unknown_param'
                  | 'invalid_param_type'
                  | 'invalid_enum_value'
                  | 'invalid_output_schema'
                  | 'invalid_edge'
                  | 'dangling_reference'
                  | 'invalid_template'
                  | 'invalid_secret_ref'
                  | 'invalid_usage'
                  | 'invalid_input_schema'
                  | 'workflow_already_exists'
                  | 'workflow_changed'
                  | 'workflow_not_published'
                  | 'idempotency_key_reused'
                  | 'approval_already_decided'
                  | 'run_already_terminal'
                  | 'run_not_finished'
                  | 'bulk_action_active'
                  | 'bulk_count_changed'
                  | 'retention_unavailable'
                  | 'feature_disabled'
                  | 'rate_limited'
                  | 'queue_full'
                  | 'range_too_large'
                  | 'compile_failed'
                  | 'compile_upstream_failed'
                  | 'secrets_unavailable'
                  | 'secret_missing'
                  | 'webhook_signature_missing'
                  | 'webhook_signature_invalid'
                  | 'database_unavailable'
                  | 'database_busy'
                  | 'draining'
                  | 'internal_error';
                details?: {
                  code: string;
                  message: string;
                  path: string;
                }[];
                message: string;
              };
            };
          };
        };
        /** @description Default Response */
        401: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              error: {
                /** @enum {string} */
                code:
                  | 'unauthorized'
                  | 'forbidden'
                  | 'webhook_secret_missing'
                  | 'webhook_secret_invalid'
                  | 'not_found'
                  | 'invalid_request'
                  | 'payload_too_large'
                  | 'unsupported_media_type'
                  | 'invalid_trigger_type'
                  | 'missing_trigger_config'
                  | 'unknown_trigger_config'
                  | 'invalid_cron'
                  | 'dangling_entry'
                  | 'duplicate_node_id'
                  | 'invalid_node_type'
                  | 'missing_required_param'
                  | 'unknown_param'
                  | 'invalid_param_type'
                  | 'invalid_enum_value'
                  | 'invalid_output_schema'
                  | 'invalid_edge'
                  | 'dangling_reference'
                  | 'invalid_template'
                  | 'invalid_secret_ref'
                  | 'invalid_usage'
                  | 'invalid_input_schema'
                  | 'workflow_already_exists'
                  | 'workflow_changed'
                  | 'workflow_not_published'
                  | 'idempotency_key_reused'
                  | 'approval_already_decided'
                  | 'run_already_terminal'
                  | 'run_not_finished'
                  | 'bulk_action_active'
                  | 'bulk_count_changed'
                  | 'retention_unavailable'
                  | 'feature_disabled'
                  | 'rate_limited'
                  | 'queue_full'
                  | 'range_too_large'
                  | 'compile_failed'
                  | 'compile_upstream_failed'
                  | 'secrets_unavailable'
                  | 'secret_missing'
                  | 'webhook_signature_missing'
                  | 'webhook_signature_invalid'
                  | 'database_unavailable'
                  | 'database_busy'
                  | 'draining'
                  | 'internal_error';
                details?: {
                  code: string;
                  message: string;
                  path: string;
                }[];
                message: string;
              };
            };
          };
        };
        /** @description Default Response */
        500: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              error: {
                /** @enum {string} */
                code:
                  | 'unauthorized'
                  | 'forbidden'
                  | 'webhook_secret_missing'
                  | 'webhook_secret_invalid'
                  | 'not_found'
                  | 'invalid_request'
                  | 'payload_too_large'
                  | 'unsupported_media_type'
                  | 'invalid_trigger_type'
                  | 'missing_trigger_config'
                  | 'unknown_trigger_config'
                  | 'invalid_cron'
                  | 'dangling_entry'
                  | 'duplicate_node_id'
                  | 'invalid_node_type'
                  | 'missing_required_param'
                  | 'unknown_param'
                  | 'invalid_param_type'
                  | 'invalid_enum_value'
                  | 'invalid_output_schema'
                  | 'invalid_edge'
                  | 'dangling_reference'
                  | 'invalid_template'
                  | 'invalid_secret_ref'
                  | 'invalid_usage'
                  | 'invalid_input_schema'
                  | 'workflow_already_exists'
                  | 'workflow_changed'
                  | 'workflow_not_published'
                  | 'idempotency_key_reused'
                  | 'approval_already_decided'
                  | 'run_already_terminal'
                  | 'run_not_finished'
                  | 'bulk_action_active'
                  | 'bulk_count_changed'
                  | 'retention_unavailable'
                  | 'feature_disabled'
                  | 'rate_limited'
                  | 'queue_full'
                  | 'range_too_large'
                  | 'compile_failed'
                  | 'compile_upstream_failed'
                  | 'secrets_unavailable'
                  | 'secret_missing'
                  | 'webhook_signature_missing'
                  | 'webhook_signature_invalid'
                  | 'database_unavailable'
                  | 'database_busy'
                  | 'draining'
                  | 'internal_error';
                details?: {
                  code: string;
                  message: string;
                  path: string;
                }[];
                message: string;
              };
            };
          };
        };
        /** @description Default Response */
        503: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              error: {
                /** @enum {string} */
                code:
                  | 'unauthorized'
                  | 'forbidden'
                  | 'webhook_secret_missing'
                  | 'webhook_secret_invalid'
                  | 'not_found'
                  | 'invalid_request'
                  | 'payload_too_large'
                  | 'unsupported_media_type'
                  | 'invalid_trigger_type'
                  | 'missing_trigger_config'
                  | 'unknown_trigger_config'
                  | 'invalid_cron'
                  | 'dangling_entry'
                  | 'duplicate_node_id'
                  | 'invalid_node_type'
                  | 'missing_required_param'
                  | 'unknown_param'
                  | 'invalid_param_type'
                  | 'invalid_enum_value'
                  | 'invalid_output_schema'
                  | 'invalid_edge'
                  | 'dangling_reference'
                  | 'invalid_template'
                  | 'invalid_secret_ref'
                  | 'invalid_usage'
                  | 'invalid_input_schema'
                  | 'workflow_already_exists'
                  | 'workflow_changed'
                  | 'workflow_not_published'
                  | 'idempotency_key_reused'
                  | 'approval_already_decided'
                  | 'run_already_terminal'
                  | 'run_not_finished'
                  | 'bulk_action_active'
                  | 'bulk_count_changed'
                  | 'retention_unavailable'
                  | 'feature_disabled'
                  | 'rate_limited'
                  | 'queue_full'
                  | 'range_too_large'
                  | 'compile_failed'
                  | 'compile_upstream_failed'
                  | 'secrets_unavailable'
                  | 'secret_missing'
                  | 'webhook_signature_missing'
                  | 'webhook_signature_invalid'
                  | 'database_unavailable'
                  | 'database_busy'
                  | 'draining'
                  | 'internal_error';
                details?: {
                  code: string;
                  message: string;
                  path: string;
                }[];
                message: string;
              };
            };
          };
        };
      };
    };
    put?: never;
    post?: never;
    delete?: never;
    options?: never;
    head?: never;
    patch?: never;
    trace?: never;
  };
  '/workflows': {
    parameters: {
      query?: never;
      header?: never;
      path?: never;
      cookie?: never;
    };
    /** @description Without limit or cursor, every workflow newest first (v1). With either, { workflows, next_cursor } keyset paged in the same order. */
    get: {
      parameters: {
        query?: {
          /** @description The previous page's next_cursor; opaque */
          cursor?: string;
          /** @description Rows per page, 1 to 200; asks for the paged reply */
          limit?: string;
        };
        header?: never;
        path?: never;
        cookie?: never;
      };
      requestBody?: never;
      responses: {
        /** @description Default Response */
        200: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json':
              | {
                  /** Format: date-time */
                  created_at: string;
                  description: string | null;
                  id: string;
                  name: string;
                  published_at: string | null;
                  /** @enum {string} */
                  status: 'draft' | 'published';
                  trigger_type: string;
                  /** Format: date-time */
                  updated_at: string;
                }[]
              | {
                  /** @description Pass back as cursor; null on the last page */
                  next_cursor: string | null;
                  workflows: {
                    /** Format: date-time */
                    created_at: string;
                    description: string | null;
                    id: string;
                    name: string;
                    published_at: string | null;
                    /** @enum {string} */
                    status: 'draft' | 'published';
                    trigger_type: string;
                    /** Format: date-time */
                    updated_at: string;
                  }[];
                };
          };
        };
        /** @description Default Response */
        400: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              error: {
                /** @enum {string} */
                code:
                  | 'unauthorized'
                  | 'forbidden'
                  | 'webhook_secret_missing'
                  | 'webhook_secret_invalid'
                  | 'not_found'
                  | 'invalid_request'
                  | 'payload_too_large'
                  | 'unsupported_media_type'
                  | 'invalid_trigger_type'
                  | 'missing_trigger_config'
                  | 'unknown_trigger_config'
                  | 'invalid_cron'
                  | 'dangling_entry'
                  | 'duplicate_node_id'
                  | 'invalid_node_type'
                  | 'missing_required_param'
                  | 'unknown_param'
                  | 'invalid_param_type'
                  | 'invalid_enum_value'
                  | 'invalid_output_schema'
                  | 'invalid_edge'
                  | 'dangling_reference'
                  | 'invalid_template'
                  | 'invalid_secret_ref'
                  | 'invalid_usage'
                  | 'invalid_input_schema'
                  | 'workflow_already_exists'
                  | 'workflow_changed'
                  | 'workflow_not_published'
                  | 'idempotency_key_reused'
                  | 'approval_already_decided'
                  | 'run_already_terminal'
                  | 'run_not_finished'
                  | 'bulk_action_active'
                  | 'bulk_count_changed'
                  | 'retention_unavailable'
                  | 'feature_disabled'
                  | 'rate_limited'
                  | 'queue_full'
                  | 'range_too_large'
                  | 'compile_failed'
                  | 'compile_upstream_failed'
                  | 'secrets_unavailable'
                  | 'secret_missing'
                  | 'webhook_signature_missing'
                  | 'webhook_signature_invalid'
                  | 'database_unavailable'
                  | 'database_busy'
                  | 'draining'
                  | 'internal_error';
                details?: {
                  code: string;
                  message: string;
                  path: string;
                }[];
                message: string;
              };
            };
          };
        };
        /** @description Default Response */
        401: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              error: {
                /** @enum {string} */
                code:
                  | 'unauthorized'
                  | 'forbidden'
                  | 'webhook_secret_missing'
                  | 'webhook_secret_invalid'
                  | 'not_found'
                  | 'invalid_request'
                  | 'payload_too_large'
                  | 'unsupported_media_type'
                  | 'invalid_trigger_type'
                  | 'missing_trigger_config'
                  | 'unknown_trigger_config'
                  | 'invalid_cron'
                  | 'dangling_entry'
                  | 'duplicate_node_id'
                  | 'invalid_node_type'
                  | 'missing_required_param'
                  | 'unknown_param'
                  | 'invalid_param_type'
                  | 'invalid_enum_value'
                  | 'invalid_output_schema'
                  | 'invalid_edge'
                  | 'dangling_reference'
                  | 'invalid_template'
                  | 'invalid_secret_ref'
                  | 'invalid_usage'
                  | 'invalid_input_schema'
                  | 'workflow_already_exists'
                  | 'workflow_changed'
                  | 'workflow_not_published'
                  | 'idempotency_key_reused'
                  | 'approval_already_decided'
                  | 'run_already_terminal'
                  | 'run_not_finished'
                  | 'bulk_action_active'
                  | 'bulk_count_changed'
                  | 'retention_unavailable'
                  | 'feature_disabled'
                  | 'rate_limited'
                  | 'queue_full'
                  | 'range_too_large'
                  | 'compile_failed'
                  | 'compile_upstream_failed'
                  | 'secrets_unavailable'
                  | 'secret_missing'
                  | 'webhook_signature_missing'
                  | 'webhook_signature_invalid'
                  | 'database_unavailable'
                  | 'database_busy'
                  | 'draining'
                  | 'internal_error';
                details?: {
                  code: string;
                  message: string;
                  path: string;
                }[];
                message: string;
              };
            };
          };
        };
        /** @description Default Response */
        500: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              error: {
                /** @enum {string} */
                code:
                  | 'unauthorized'
                  | 'forbidden'
                  | 'webhook_secret_missing'
                  | 'webhook_secret_invalid'
                  | 'not_found'
                  | 'invalid_request'
                  | 'payload_too_large'
                  | 'unsupported_media_type'
                  | 'invalid_trigger_type'
                  | 'missing_trigger_config'
                  | 'unknown_trigger_config'
                  | 'invalid_cron'
                  | 'dangling_entry'
                  | 'duplicate_node_id'
                  | 'invalid_node_type'
                  | 'missing_required_param'
                  | 'unknown_param'
                  | 'invalid_param_type'
                  | 'invalid_enum_value'
                  | 'invalid_output_schema'
                  | 'invalid_edge'
                  | 'dangling_reference'
                  | 'invalid_template'
                  | 'invalid_secret_ref'
                  | 'invalid_usage'
                  | 'invalid_input_schema'
                  | 'workflow_already_exists'
                  | 'workflow_changed'
                  | 'workflow_not_published'
                  | 'idempotency_key_reused'
                  | 'approval_already_decided'
                  | 'run_already_terminal'
                  | 'run_not_finished'
                  | 'bulk_action_active'
                  | 'bulk_count_changed'
                  | 'retention_unavailable'
                  | 'feature_disabled'
                  | 'rate_limited'
                  | 'queue_full'
                  | 'range_too_large'
                  | 'compile_failed'
                  | 'compile_upstream_failed'
                  | 'secrets_unavailable'
                  | 'secret_missing'
                  | 'webhook_signature_missing'
                  | 'webhook_signature_invalid'
                  | 'database_unavailable'
                  | 'database_busy'
                  | 'draining'
                  | 'internal_error';
                details?: {
                  code: string;
                  message: string;
                  path: string;
                }[];
                message: string;
              };
            };
          };
        };
        /** @description Default Response */
        503: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              error: {
                /** @enum {string} */
                code:
                  | 'unauthorized'
                  | 'forbidden'
                  | 'webhook_secret_missing'
                  | 'webhook_secret_invalid'
                  | 'not_found'
                  | 'invalid_request'
                  | 'payload_too_large'
                  | 'unsupported_media_type'
                  | 'invalid_trigger_type'
                  | 'missing_trigger_config'
                  | 'unknown_trigger_config'
                  | 'invalid_cron'
                  | 'dangling_entry'
                  | 'duplicate_node_id'
                  | 'invalid_node_type'
                  | 'missing_required_param'
                  | 'unknown_param'
                  | 'invalid_param_type'
                  | 'invalid_enum_value'
                  | 'invalid_output_schema'
                  | 'invalid_edge'
                  | 'dangling_reference'
                  | 'invalid_template'
                  | 'invalid_secret_ref'
                  | 'invalid_usage'
                  | 'invalid_input_schema'
                  | 'workflow_already_exists'
                  | 'workflow_changed'
                  | 'workflow_not_published'
                  | 'idempotency_key_reused'
                  | 'approval_already_decided'
                  | 'run_already_terminal'
                  | 'run_not_finished'
                  | 'bulk_action_active'
                  | 'bulk_count_changed'
                  | 'retention_unavailable'
                  | 'feature_disabled'
                  | 'rate_limited'
                  | 'queue_full'
                  | 'range_too_large'
                  | 'compile_failed'
                  | 'compile_upstream_failed'
                  | 'secrets_unavailable'
                  | 'secret_missing'
                  | 'webhook_signature_missing'
                  | 'webhook_signature_invalid'
                  | 'database_unavailable'
                  | 'database_busy'
                  | 'draining'
                  | 'internal_error';
                details?: {
                  code: string;
                  message: string;
                  path: string;
                }[];
                message: string;
              };
            };
          };
        };
      };
    };
    put?: never;
    post: {
      parameters: {
        query?: never;
        header?: never;
        path?: never;
        cookie?: never;
      };
      requestBody: {
        content: {
          'application/json': {
            description?: string;
            entry: string;
            id: string;
            limits: {
              max_ai_tokens?: number;
              max_steps: number;
              timeout_seconds?: number;
            };
            name: string;
            nodes: {
              id: string;
              next?: string | null;
              on_false?: string | null;
              on_true?: string | null;
              params?: {
                [key: string]: unknown;
              };
              type: string;
            }[];
            trigger: {
              catch_up?: string;
              cron?: string;
              dedupe?: boolean;
              overlap?: string;
              priority?: string;
              secret?: string;
              signing_secret?: string;
              timezone?: string;
              type: string;
            };
            usage?: {
              /** @description Sample inputs; each must match input_schema */
              examples?: {
                input: {
                  [key: string]: unknown;
                };
                name: string;
              }[];
              /** @description JSON Schema (draft 2020-12) for `trigger.body`, at most 8 KiB: an object root, and only type, properties, required, additionalProperties, items, enum and const of scalars, format (date, time, date-time, duration, email, hostname, ipv4, ipv6, uri, uuid), size and number limits, title, description and $comment; up to 16 levels, 100 properties and 100 enum values per subschema */
              input_schema?: {
                [key: string]: unknown;
              };
              /** @description What a finished run produces or changes */
              returns?: string;
              /** @description One paragraph: the situation this workflow is for, and what it is not for */
              when_to_use: string;
            };
          };
        };
      };
      responses: {
        /** @description Default Response */
        201: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              /** Format: date-time */
              created_at: string;
              definition: {
                description?: string;
                entry: string;
                id: string;
                limits: {
                  max_ai_tokens?: number;
                  max_steps: number;
                  timeout_seconds?: number;
                };
                name: string;
                nodes: {
                  id: string;
                  next?: string | null;
                  on_false?: string | null;
                  on_true?: string | null;
                  params?: {
                    [key: string]: unknown;
                  };
                  type: string;
                }[];
                trigger: {
                  catch_up?: string;
                  cron?: string;
                  dedupe?: boolean;
                  overlap?: string;
                  priority?: string;
                  /** @enum {string} */
                  secret?: '[Redacted]';
                  signing_secret?: string;
                  timezone?: string;
                  type: string;
                };
                usage?: {
                  /** @description Sample inputs; each must match input_schema */
                  examples?: {
                    input: {
                      [key: string]: unknown;
                    };
                    name: string;
                  }[];
                  /** @description JSON Schema (draft 2020-12) for `trigger.body`, at most 8 KiB: an object root, and only type, properties, required, additionalProperties, items, enum and const of scalars, format (date, time, date-time, duration, email, hostname, ipv4, ipv6, uri, uuid), size and number limits, title, description and $comment; up to 16 levels, 100 properties and 100 enum values per subschema */
                  input_schema?: {
                    [key: string]: unknown;
                  };
                  /** @description What a finished run produces or changes */
                  returns?: string;
                  /** @description One paragraph: the situation this workflow is for, and what it is not for */
                  when_to_use: string;
                };
              };
              description: string | null;
              id: string;
              name: string;
              published_at: string | null;
              /** @enum {string} */
              status: 'draft' | 'published';
              trigger_type: string;
              /** Format: date-time */
              updated_at: string;
              warnings?: {
                code: string;
                message: string;
                path: string;
              }[];
            };
          };
        };
        /** @description Default Response */
        400: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              error: {
                /** @enum {string} */
                code:
                  | 'unauthorized'
                  | 'forbidden'
                  | 'webhook_secret_missing'
                  | 'webhook_secret_invalid'
                  | 'not_found'
                  | 'invalid_request'
                  | 'payload_too_large'
                  | 'unsupported_media_type'
                  | 'invalid_trigger_type'
                  | 'missing_trigger_config'
                  | 'unknown_trigger_config'
                  | 'invalid_cron'
                  | 'dangling_entry'
                  | 'duplicate_node_id'
                  | 'invalid_node_type'
                  | 'missing_required_param'
                  | 'unknown_param'
                  | 'invalid_param_type'
                  | 'invalid_enum_value'
                  | 'invalid_output_schema'
                  | 'invalid_edge'
                  | 'dangling_reference'
                  | 'invalid_template'
                  | 'invalid_secret_ref'
                  | 'invalid_usage'
                  | 'invalid_input_schema'
                  | 'workflow_already_exists'
                  | 'workflow_changed'
                  | 'workflow_not_published'
                  | 'idempotency_key_reused'
                  | 'approval_already_decided'
                  | 'run_already_terminal'
                  | 'run_not_finished'
                  | 'bulk_action_active'
                  | 'bulk_count_changed'
                  | 'retention_unavailable'
                  | 'feature_disabled'
                  | 'rate_limited'
                  | 'queue_full'
                  | 'range_too_large'
                  | 'compile_failed'
                  | 'compile_upstream_failed'
                  | 'secrets_unavailable'
                  | 'secret_missing'
                  | 'webhook_signature_missing'
                  | 'webhook_signature_invalid'
                  | 'database_unavailable'
                  | 'database_busy'
                  | 'draining'
                  | 'internal_error';
                details?: {
                  code: string;
                  message: string;
                  path: string;
                }[];
                message: string;
              };
            };
          };
        };
        /** @description Default Response */
        401: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              error: {
                /** @enum {string} */
                code:
                  | 'unauthorized'
                  | 'forbidden'
                  | 'webhook_secret_missing'
                  | 'webhook_secret_invalid'
                  | 'not_found'
                  | 'invalid_request'
                  | 'payload_too_large'
                  | 'unsupported_media_type'
                  | 'invalid_trigger_type'
                  | 'missing_trigger_config'
                  | 'unknown_trigger_config'
                  | 'invalid_cron'
                  | 'dangling_entry'
                  | 'duplicate_node_id'
                  | 'invalid_node_type'
                  | 'missing_required_param'
                  | 'unknown_param'
                  | 'invalid_param_type'
                  | 'invalid_enum_value'
                  | 'invalid_output_schema'
                  | 'invalid_edge'
                  | 'dangling_reference'
                  | 'invalid_template'
                  | 'invalid_secret_ref'
                  | 'invalid_usage'
                  | 'invalid_input_schema'
                  | 'workflow_already_exists'
                  | 'workflow_changed'
                  | 'workflow_not_published'
                  | 'idempotency_key_reused'
                  | 'approval_already_decided'
                  | 'run_already_terminal'
                  | 'run_not_finished'
                  | 'bulk_action_active'
                  | 'bulk_count_changed'
                  | 'retention_unavailable'
                  | 'feature_disabled'
                  | 'rate_limited'
                  | 'queue_full'
                  | 'range_too_large'
                  | 'compile_failed'
                  | 'compile_upstream_failed'
                  | 'secrets_unavailable'
                  | 'secret_missing'
                  | 'webhook_signature_missing'
                  | 'webhook_signature_invalid'
                  | 'database_unavailable'
                  | 'database_busy'
                  | 'draining'
                  | 'internal_error';
                details?: {
                  code: string;
                  message: string;
                  path: string;
                }[];
                message: string;
              };
            };
          };
        };
        /** @description Default Response */
        404: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              error: {
                /** @enum {string} */
                code:
                  | 'unauthorized'
                  | 'forbidden'
                  | 'webhook_secret_missing'
                  | 'webhook_secret_invalid'
                  | 'not_found'
                  | 'invalid_request'
                  | 'payload_too_large'
                  | 'unsupported_media_type'
                  | 'invalid_trigger_type'
                  | 'missing_trigger_config'
                  | 'unknown_trigger_config'
                  | 'invalid_cron'
                  | 'dangling_entry'
                  | 'duplicate_node_id'
                  | 'invalid_node_type'
                  | 'missing_required_param'
                  | 'unknown_param'
                  | 'invalid_param_type'
                  | 'invalid_enum_value'
                  | 'invalid_output_schema'
                  | 'invalid_edge'
                  | 'dangling_reference'
                  | 'invalid_template'
                  | 'invalid_secret_ref'
                  | 'invalid_usage'
                  | 'invalid_input_schema'
                  | 'workflow_already_exists'
                  | 'workflow_changed'
                  | 'workflow_not_published'
                  | 'idempotency_key_reused'
                  | 'approval_already_decided'
                  | 'run_already_terminal'
                  | 'run_not_finished'
                  | 'bulk_action_active'
                  | 'bulk_count_changed'
                  | 'retention_unavailable'
                  | 'feature_disabled'
                  | 'rate_limited'
                  | 'queue_full'
                  | 'range_too_large'
                  | 'compile_failed'
                  | 'compile_upstream_failed'
                  | 'secrets_unavailable'
                  | 'secret_missing'
                  | 'webhook_signature_missing'
                  | 'webhook_signature_invalid'
                  | 'database_unavailable'
                  | 'database_busy'
                  | 'draining'
                  | 'internal_error';
                details?: {
                  code: string;
                  message: string;
                  path: string;
                }[];
                message: string;
              };
            };
          };
        };
        /** @description Default Response */
        409: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              error: {
                /** @enum {string} */
                code:
                  | 'unauthorized'
                  | 'forbidden'
                  | 'webhook_secret_missing'
                  | 'webhook_secret_invalid'
                  | 'not_found'
                  | 'invalid_request'
                  | 'payload_too_large'
                  | 'unsupported_media_type'
                  | 'invalid_trigger_type'
                  | 'missing_trigger_config'
                  | 'unknown_trigger_config'
                  | 'invalid_cron'
                  | 'dangling_entry'
                  | 'duplicate_node_id'
                  | 'invalid_node_type'
                  | 'missing_required_param'
                  | 'unknown_param'
                  | 'invalid_param_type'
                  | 'invalid_enum_value'
                  | 'invalid_output_schema'
                  | 'invalid_edge'
                  | 'dangling_reference'
                  | 'invalid_template'
                  | 'invalid_secret_ref'
                  | 'invalid_usage'
                  | 'invalid_input_schema'
                  | 'workflow_already_exists'
                  | 'workflow_changed'
                  | 'workflow_not_published'
                  | 'idempotency_key_reused'
                  | 'approval_already_decided'
                  | 'run_already_terminal'
                  | 'run_not_finished'
                  | 'bulk_action_active'
                  | 'bulk_count_changed'
                  | 'retention_unavailable'
                  | 'feature_disabled'
                  | 'rate_limited'
                  | 'queue_full'
                  | 'range_too_large'
                  | 'compile_failed'
                  | 'compile_upstream_failed'
                  | 'secrets_unavailable'
                  | 'secret_missing'
                  | 'webhook_signature_missing'
                  | 'webhook_signature_invalid'
                  | 'database_unavailable'
                  | 'database_busy'
                  | 'draining'
                  | 'internal_error';
                details?: {
                  code: string;
                  message: string;
                  path: string;
                }[];
                message: string;
              };
            };
          };
        };
        /** @description Default Response */
        413: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              error: {
                /** @enum {string} */
                code:
                  | 'unauthorized'
                  | 'forbidden'
                  | 'webhook_secret_missing'
                  | 'webhook_secret_invalid'
                  | 'not_found'
                  | 'invalid_request'
                  | 'payload_too_large'
                  | 'unsupported_media_type'
                  | 'invalid_trigger_type'
                  | 'missing_trigger_config'
                  | 'unknown_trigger_config'
                  | 'invalid_cron'
                  | 'dangling_entry'
                  | 'duplicate_node_id'
                  | 'invalid_node_type'
                  | 'missing_required_param'
                  | 'unknown_param'
                  | 'invalid_param_type'
                  | 'invalid_enum_value'
                  | 'invalid_output_schema'
                  | 'invalid_edge'
                  | 'dangling_reference'
                  | 'invalid_template'
                  | 'invalid_secret_ref'
                  | 'invalid_usage'
                  | 'invalid_input_schema'
                  | 'workflow_already_exists'
                  | 'workflow_changed'
                  | 'workflow_not_published'
                  | 'idempotency_key_reused'
                  | 'approval_already_decided'
                  | 'run_already_terminal'
                  | 'run_not_finished'
                  | 'bulk_action_active'
                  | 'bulk_count_changed'
                  | 'retention_unavailable'
                  | 'feature_disabled'
                  | 'rate_limited'
                  | 'queue_full'
                  | 'range_too_large'
                  | 'compile_failed'
                  | 'compile_upstream_failed'
                  | 'secrets_unavailable'
                  | 'secret_missing'
                  | 'webhook_signature_missing'
                  | 'webhook_signature_invalid'
                  | 'database_unavailable'
                  | 'database_busy'
                  | 'draining'
                  | 'internal_error';
                details?: {
                  code: string;
                  message: string;
                  path: string;
                }[];
                message: string;
              };
            };
          };
        };
        /** @description Default Response */
        415: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              error: {
                /** @enum {string} */
                code:
                  | 'unauthorized'
                  | 'forbidden'
                  | 'webhook_secret_missing'
                  | 'webhook_secret_invalid'
                  | 'not_found'
                  | 'invalid_request'
                  | 'payload_too_large'
                  | 'unsupported_media_type'
                  | 'invalid_trigger_type'
                  | 'missing_trigger_config'
                  | 'unknown_trigger_config'
                  | 'invalid_cron'
                  | 'dangling_entry'
                  | 'duplicate_node_id'
                  | 'invalid_node_type'
                  | 'missing_required_param'
                  | 'unknown_param'
                  | 'invalid_param_type'
                  | 'invalid_enum_value'
                  | 'invalid_output_schema'
                  | 'invalid_edge'
                  | 'dangling_reference'
                  | 'invalid_template'
                  | 'invalid_secret_ref'
                  | 'invalid_usage'
                  | 'invalid_input_schema'
                  | 'workflow_already_exists'
                  | 'workflow_changed'
                  | 'workflow_not_published'
                  | 'idempotency_key_reused'
                  | 'approval_already_decided'
                  | 'run_already_terminal'
                  | 'run_not_finished'
                  | 'bulk_action_active'
                  | 'bulk_count_changed'
                  | 'retention_unavailable'
                  | 'feature_disabled'
                  | 'rate_limited'
                  | 'queue_full'
                  | 'range_too_large'
                  | 'compile_failed'
                  | 'compile_upstream_failed'
                  | 'secrets_unavailable'
                  | 'secret_missing'
                  | 'webhook_signature_missing'
                  | 'webhook_signature_invalid'
                  | 'database_unavailable'
                  | 'database_busy'
                  | 'draining'
                  | 'internal_error';
                details?: {
                  code: string;
                  message: string;
                  path: string;
                }[];
                message: string;
              };
            };
          };
        };
        /** @description Default Response */
        422: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              error: {
                /** @enum {string} */
                code:
                  | 'unauthorized'
                  | 'forbidden'
                  | 'webhook_secret_missing'
                  | 'webhook_secret_invalid'
                  | 'not_found'
                  | 'invalid_request'
                  | 'payload_too_large'
                  | 'unsupported_media_type'
                  | 'invalid_trigger_type'
                  | 'missing_trigger_config'
                  | 'unknown_trigger_config'
                  | 'invalid_cron'
                  | 'dangling_entry'
                  | 'duplicate_node_id'
                  | 'invalid_node_type'
                  | 'missing_required_param'
                  | 'unknown_param'
                  | 'invalid_param_type'
                  | 'invalid_enum_value'
                  | 'invalid_output_schema'
                  | 'invalid_edge'
                  | 'dangling_reference'
                  | 'invalid_template'
                  | 'invalid_secret_ref'
                  | 'invalid_usage'
                  | 'invalid_input_schema'
                  | 'workflow_already_exists'
                  | 'workflow_changed'
                  | 'workflow_not_published'
                  | 'idempotency_key_reused'
                  | 'approval_already_decided'
                  | 'run_already_terminal'
                  | 'run_not_finished'
                  | 'bulk_action_active'
                  | 'bulk_count_changed'
                  | 'retention_unavailable'
                  | 'feature_disabled'
                  | 'rate_limited'
                  | 'queue_full'
                  | 'range_too_large'
                  | 'compile_failed'
                  | 'compile_upstream_failed'
                  | 'secrets_unavailable'
                  | 'secret_missing'
                  | 'webhook_signature_missing'
                  | 'webhook_signature_invalid'
                  | 'database_unavailable'
                  | 'database_busy'
                  | 'draining'
                  | 'internal_error';
                details?: {
                  code: string;
                  message: string;
                  path: string;
                }[];
                message: string;
              };
            };
          };
        };
        /** @description Default Response */
        500: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              error: {
                /** @enum {string} */
                code:
                  | 'unauthorized'
                  | 'forbidden'
                  | 'webhook_secret_missing'
                  | 'webhook_secret_invalid'
                  | 'not_found'
                  | 'invalid_request'
                  | 'payload_too_large'
                  | 'unsupported_media_type'
                  | 'invalid_trigger_type'
                  | 'missing_trigger_config'
                  | 'unknown_trigger_config'
                  | 'invalid_cron'
                  | 'dangling_entry'
                  | 'duplicate_node_id'
                  | 'invalid_node_type'
                  | 'missing_required_param'
                  | 'unknown_param'
                  | 'invalid_param_type'
                  | 'invalid_enum_value'
                  | 'invalid_output_schema'
                  | 'invalid_edge'
                  | 'dangling_reference'
                  | 'invalid_template'
                  | 'invalid_secret_ref'
                  | 'invalid_usage'
                  | 'invalid_input_schema'
                  | 'workflow_already_exists'
                  | 'workflow_changed'
                  | 'workflow_not_published'
                  | 'idempotency_key_reused'
                  | 'approval_already_decided'
                  | 'run_already_terminal'
                  | 'run_not_finished'
                  | 'bulk_action_active'
                  | 'bulk_count_changed'
                  | 'retention_unavailable'
                  | 'feature_disabled'
                  | 'rate_limited'
                  | 'queue_full'
                  | 'range_too_large'
                  | 'compile_failed'
                  | 'compile_upstream_failed'
                  | 'secrets_unavailable'
                  | 'secret_missing'
                  | 'webhook_signature_missing'
                  | 'webhook_signature_invalid'
                  | 'database_unavailable'
                  | 'database_busy'
                  | 'draining'
                  | 'internal_error';
                details?: {
                  code: string;
                  message: string;
                  path: string;
                }[];
                message: string;
              };
            };
          };
        };
        /** @description Default Response */
        503: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              error: {
                /** @enum {string} */
                code:
                  | 'unauthorized'
                  | 'forbidden'
                  | 'webhook_secret_missing'
                  | 'webhook_secret_invalid'
                  | 'not_found'
                  | 'invalid_request'
                  | 'payload_too_large'
                  | 'unsupported_media_type'
                  | 'invalid_trigger_type'
                  | 'missing_trigger_config'
                  | 'unknown_trigger_config'
                  | 'invalid_cron'
                  | 'dangling_entry'
                  | 'duplicate_node_id'
                  | 'invalid_node_type'
                  | 'missing_required_param'
                  | 'unknown_param'
                  | 'invalid_param_type'
                  | 'invalid_enum_value'
                  | 'invalid_output_schema'
                  | 'invalid_edge'
                  | 'dangling_reference'
                  | 'invalid_template'
                  | 'invalid_secret_ref'
                  | 'invalid_usage'
                  | 'invalid_input_schema'
                  | 'workflow_already_exists'
                  | 'workflow_changed'
                  | 'workflow_not_published'
                  | 'idempotency_key_reused'
                  | 'approval_already_decided'
                  | 'run_already_terminal'
                  | 'run_not_finished'
                  | 'bulk_action_active'
                  | 'bulk_count_changed'
                  | 'retention_unavailable'
                  | 'feature_disabled'
                  | 'rate_limited'
                  | 'queue_full'
                  | 'range_too_large'
                  | 'compile_failed'
                  | 'compile_upstream_failed'
                  | 'secrets_unavailable'
                  | 'secret_missing'
                  | 'webhook_signature_missing'
                  | 'webhook_signature_invalid'
                  | 'database_unavailable'
                  | 'database_busy'
                  | 'draining'
                  | 'internal_error';
                details?: {
                  code: string;
                  message: string;
                  path: string;
                }[];
                message: string;
              };
            };
          };
        };
      };
    };
    delete?: never;
    options?: never;
    head?: never;
    patch?: never;
    trace?: never;
  };
  '/workflows/{workflowId}': {
    parameters: {
      query?: never;
      header?: never;
      path?: never;
      cookie?: never;
    };
    get: {
      parameters: {
        query?: never;
        header?: never;
        path: {
          workflowId: string;
        };
        cookie?: never;
      };
      requestBody?: never;
      responses: {
        /** @description Default Response */
        200: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              /** Format: date-time */
              created_at: string;
              definition: {
                description?: string;
                entry: string;
                id: string;
                limits: {
                  max_ai_tokens?: number;
                  max_steps: number;
                  timeout_seconds?: number;
                };
                name: string;
                nodes: {
                  id: string;
                  next?: string | null;
                  on_false?: string | null;
                  on_true?: string | null;
                  params?: {
                    [key: string]: unknown;
                  };
                  type: string;
                }[];
                trigger: {
                  catch_up?: string;
                  cron?: string;
                  dedupe?: boolean;
                  overlap?: string;
                  priority?: string;
                  /** @enum {string} */
                  secret?: '[Redacted]';
                  signing_secret?: string;
                  timezone?: string;
                  type: string;
                };
                usage?: {
                  /** @description Sample inputs; each must match input_schema */
                  examples?: {
                    input: {
                      [key: string]: unknown;
                    };
                    name: string;
                  }[];
                  /** @description JSON Schema (draft 2020-12) for `trigger.body`, at most 8 KiB: an object root, and only type, properties, required, additionalProperties, items, enum and const of scalars, format (date, time, date-time, duration, email, hostname, ipv4, ipv6, uri, uuid), size and number limits, title, description and $comment; up to 16 levels, 100 properties and 100 enum values per subschema */
                  input_schema?: {
                    [key: string]: unknown;
                  };
                  /** @description What a finished run produces or changes */
                  returns?: string;
                  /** @description One paragraph: the situation this workflow is for, and what it is not for */
                  when_to_use: string;
                };
              };
              description: string | null;
              id: string;
              name: string;
              published_at: string | null;
              /** @enum {string} */
              status: 'draft' | 'published';
              trigger_type: string;
              /** Format: date-time */
              updated_at: string;
              warnings?: {
                code: string;
                message: string;
                path: string;
              }[];
            };
          };
        };
        /** @description Default Response */
        400: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              error: {
                /** @enum {string} */
                code:
                  | 'unauthorized'
                  | 'forbidden'
                  | 'webhook_secret_missing'
                  | 'webhook_secret_invalid'
                  | 'not_found'
                  | 'invalid_request'
                  | 'payload_too_large'
                  | 'unsupported_media_type'
                  | 'invalid_trigger_type'
                  | 'missing_trigger_config'
                  | 'unknown_trigger_config'
                  | 'invalid_cron'
                  | 'dangling_entry'
                  | 'duplicate_node_id'
                  | 'invalid_node_type'
                  | 'missing_required_param'
                  | 'unknown_param'
                  | 'invalid_param_type'
                  | 'invalid_enum_value'
                  | 'invalid_output_schema'
                  | 'invalid_edge'
                  | 'dangling_reference'
                  | 'invalid_template'
                  | 'invalid_secret_ref'
                  | 'invalid_usage'
                  | 'invalid_input_schema'
                  | 'workflow_already_exists'
                  | 'workflow_changed'
                  | 'workflow_not_published'
                  | 'idempotency_key_reused'
                  | 'approval_already_decided'
                  | 'run_already_terminal'
                  | 'run_not_finished'
                  | 'bulk_action_active'
                  | 'bulk_count_changed'
                  | 'retention_unavailable'
                  | 'feature_disabled'
                  | 'rate_limited'
                  | 'queue_full'
                  | 'range_too_large'
                  | 'compile_failed'
                  | 'compile_upstream_failed'
                  | 'secrets_unavailable'
                  | 'secret_missing'
                  | 'webhook_signature_missing'
                  | 'webhook_signature_invalid'
                  | 'database_unavailable'
                  | 'database_busy'
                  | 'draining'
                  | 'internal_error';
                details?: {
                  code: string;
                  message: string;
                  path: string;
                }[];
                message: string;
              };
            };
          };
        };
        /** @description Default Response */
        401: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              error: {
                /** @enum {string} */
                code:
                  | 'unauthorized'
                  | 'forbidden'
                  | 'webhook_secret_missing'
                  | 'webhook_secret_invalid'
                  | 'not_found'
                  | 'invalid_request'
                  | 'payload_too_large'
                  | 'unsupported_media_type'
                  | 'invalid_trigger_type'
                  | 'missing_trigger_config'
                  | 'unknown_trigger_config'
                  | 'invalid_cron'
                  | 'dangling_entry'
                  | 'duplicate_node_id'
                  | 'invalid_node_type'
                  | 'missing_required_param'
                  | 'unknown_param'
                  | 'invalid_param_type'
                  | 'invalid_enum_value'
                  | 'invalid_output_schema'
                  | 'invalid_edge'
                  | 'dangling_reference'
                  | 'invalid_template'
                  | 'invalid_secret_ref'
                  | 'invalid_usage'
                  | 'invalid_input_schema'
                  | 'workflow_already_exists'
                  | 'workflow_changed'
                  | 'workflow_not_published'
                  | 'idempotency_key_reused'
                  | 'approval_already_decided'
                  | 'run_already_terminal'
                  | 'run_not_finished'
                  | 'bulk_action_active'
                  | 'bulk_count_changed'
                  | 'retention_unavailable'
                  | 'feature_disabled'
                  | 'rate_limited'
                  | 'queue_full'
                  | 'range_too_large'
                  | 'compile_failed'
                  | 'compile_upstream_failed'
                  | 'secrets_unavailable'
                  | 'secret_missing'
                  | 'webhook_signature_missing'
                  | 'webhook_signature_invalid'
                  | 'database_unavailable'
                  | 'database_busy'
                  | 'draining'
                  | 'internal_error';
                details?: {
                  code: string;
                  message: string;
                  path: string;
                }[];
                message: string;
              };
            };
          };
        };
        /** @description Default Response */
        404: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              error: {
                /** @enum {string} */
                code:
                  | 'unauthorized'
                  | 'forbidden'
                  | 'webhook_secret_missing'
                  | 'webhook_secret_invalid'
                  | 'not_found'
                  | 'invalid_request'
                  | 'payload_too_large'
                  | 'unsupported_media_type'
                  | 'invalid_trigger_type'
                  | 'missing_trigger_config'
                  | 'unknown_trigger_config'
                  | 'invalid_cron'
                  | 'dangling_entry'
                  | 'duplicate_node_id'
                  | 'invalid_node_type'
                  | 'missing_required_param'
                  | 'unknown_param'
                  | 'invalid_param_type'
                  | 'invalid_enum_value'
                  | 'invalid_output_schema'
                  | 'invalid_edge'
                  | 'dangling_reference'
                  | 'invalid_template'
                  | 'invalid_secret_ref'
                  | 'invalid_usage'
                  | 'invalid_input_schema'
                  | 'workflow_already_exists'
                  | 'workflow_changed'
                  | 'workflow_not_published'
                  | 'idempotency_key_reused'
                  | 'approval_already_decided'
                  | 'run_already_terminal'
                  | 'run_not_finished'
                  | 'bulk_action_active'
                  | 'bulk_count_changed'
                  | 'retention_unavailable'
                  | 'feature_disabled'
                  | 'rate_limited'
                  | 'queue_full'
                  | 'range_too_large'
                  | 'compile_failed'
                  | 'compile_upstream_failed'
                  | 'secrets_unavailable'
                  | 'secret_missing'
                  | 'webhook_signature_missing'
                  | 'webhook_signature_invalid'
                  | 'database_unavailable'
                  | 'database_busy'
                  | 'draining'
                  | 'internal_error';
                details?: {
                  code: string;
                  message: string;
                  path: string;
                }[];
                message: string;
              };
            };
          };
        };
        /** @description Default Response */
        500: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              error: {
                /** @enum {string} */
                code:
                  | 'unauthorized'
                  | 'forbidden'
                  | 'webhook_secret_missing'
                  | 'webhook_secret_invalid'
                  | 'not_found'
                  | 'invalid_request'
                  | 'payload_too_large'
                  | 'unsupported_media_type'
                  | 'invalid_trigger_type'
                  | 'missing_trigger_config'
                  | 'unknown_trigger_config'
                  | 'invalid_cron'
                  | 'dangling_entry'
                  | 'duplicate_node_id'
                  | 'invalid_node_type'
                  | 'missing_required_param'
                  | 'unknown_param'
                  | 'invalid_param_type'
                  | 'invalid_enum_value'
                  | 'invalid_output_schema'
                  | 'invalid_edge'
                  | 'dangling_reference'
                  | 'invalid_template'
                  | 'invalid_secret_ref'
                  | 'invalid_usage'
                  | 'invalid_input_schema'
                  | 'workflow_already_exists'
                  | 'workflow_changed'
                  | 'workflow_not_published'
                  | 'idempotency_key_reused'
                  | 'approval_already_decided'
                  | 'run_already_terminal'
                  | 'run_not_finished'
                  | 'bulk_action_active'
                  | 'bulk_count_changed'
                  | 'retention_unavailable'
                  | 'feature_disabled'
                  | 'rate_limited'
                  | 'queue_full'
                  | 'range_too_large'
                  | 'compile_failed'
                  | 'compile_upstream_failed'
                  | 'secrets_unavailable'
                  | 'secret_missing'
                  | 'webhook_signature_missing'
                  | 'webhook_signature_invalid'
                  | 'database_unavailable'
                  | 'database_busy'
                  | 'draining'
                  | 'internal_error';
                details?: {
                  code: string;
                  message: string;
                  path: string;
                }[];
                message: string;
              };
            };
          };
        };
        /** @description Default Response */
        503: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              error: {
                /** @enum {string} */
                code:
                  | 'unauthorized'
                  | 'forbidden'
                  | 'webhook_secret_missing'
                  | 'webhook_secret_invalid'
                  | 'not_found'
                  | 'invalid_request'
                  | 'payload_too_large'
                  | 'unsupported_media_type'
                  | 'invalid_trigger_type'
                  | 'missing_trigger_config'
                  | 'unknown_trigger_config'
                  | 'invalid_cron'
                  | 'dangling_entry'
                  | 'duplicate_node_id'
                  | 'invalid_node_type'
                  | 'missing_required_param'
                  | 'unknown_param'
                  | 'invalid_param_type'
                  | 'invalid_enum_value'
                  | 'invalid_output_schema'
                  | 'invalid_edge'
                  | 'dangling_reference'
                  | 'invalid_template'
                  | 'invalid_secret_ref'
                  | 'invalid_usage'
                  | 'invalid_input_schema'
                  | 'workflow_already_exists'
                  | 'workflow_changed'
                  | 'workflow_not_published'
                  | 'idempotency_key_reused'
                  | 'approval_already_decided'
                  | 'run_already_terminal'
                  | 'run_not_finished'
                  | 'bulk_action_active'
                  | 'bulk_count_changed'
                  | 'retention_unavailable'
                  | 'feature_disabled'
                  | 'rate_limited'
                  | 'queue_full'
                  | 'range_too_large'
                  | 'compile_failed'
                  | 'compile_upstream_failed'
                  | 'secrets_unavailable'
                  | 'secret_missing'
                  | 'webhook_signature_missing'
                  | 'webhook_signature_invalid'
                  | 'database_unavailable'
                  | 'database_busy'
                  | 'draining'
                  | 'internal_error';
                details?: {
                  code: string;
                  message: string;
                  path: string;
                }[];
                message: string;
              };
            };
          };
        };
      };
    };
    put: {
      parameters: {
        query?: never;
        header?: never;
        path: {
          workflowId: string;
        };
        cookie?: never;
      };
      requestBody: {
        content: {
          'application/json': {
            description?: string;
            entry: string;
            id: string;
            limits: {
              max_ai_tokens?: number;
              max_steps: number;
              timeout_seconds?: number;
            };
            name: string;
            nodes: {
              id: string;
              next?: string | null;
              on_false?: string | null;
              on_true?: string | null;
              params?: {
                [key: string]: unknown;
              };
              type: string;
            }[];
            trigger: {
              catch_up?: string;
              cron?: string;
              dedupe?: boolean;
              overlap?: string;
              priority?: string;
              secret?: string;
              signing_secret?: string;
              timezone?: string;
              type: string;
            };
            usage?: {
              /** @description Sample inputs; each must match input_schema */
              examples?: {
                input: {
                  [key: string]: unknown;
                };
                name: string;
              }[];
              /** @description JSON Schema (draft 2020-12) for `trigger.body`, at most 8 KiB: an object root, and only type, properties, required, additionalProperties, items, enum and const of scalars, format (date, time, date-time, duration, email, hostname, ipv4, ipv6, uri, uuid), size and number limits, title, description and $comment; up to 16 levels, 100 properties and 100 enum values per subschema */
              input_schema?: {
                [key: string]: unknown;
              };
              /** @description What a finished run produces or changes */
              returns?: string;
              /** @description One paragraph: the situation this workflow is for, and what it is not for */
              when_to_use: string;
            };
          };
        };
      };
      responses: {
        /** @description Default Response */
        200: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              /** Format: date-time */
              created_at: string;
              definition: {
                description?: string;
                entry: string;
                id: string;
                limits: {
                  max_ai_tokens?: number;
                  max_steps: number;
                  timeout_seconds?: number;
                };
                name: string;
                nodes: {
                  id: string;
                  next?: string | null;
                  on_false?: string | null;
                  on_true?: string | null;
                  params?: {
                    [key: string]: unknown;
                  };
                  type: string;
                }[];
                trigger: {
                  catch_up?: string;
                  cron?: string;
                  dedupe?: boolean;
                  overlap?: string;
                  priority?: string;
                  /** @enum {string} */
                  secret?: '[Redacted]';
                  signing_secret?: string;
                  timezone?: string;
                  type: string;
                };
                usage?: {
                  /** @description Sample inputs; each must match input_schema */
                  examples?: {
                    input: {
                      [key: string]: unknown;
                    };
                    name: string;
                  }[];
                  /** @description JSON Schema (draft 2020-12) for `trigger.body`, at most 8 KiB: an object root, and only type, properties, required, additionalProperties, items, enum and const of scalars, format (date, time, date-time, duration, email, hostname, ipv4, ipv6, uri, uuid), size and number limits, title, description and $comment; up to 16 levels, 100 properties and 100 enum values per subschema */
                  input_schema?: {
                    [key: string]: unknown;
                  };
                  /** @description What a finished run produces or changes */
                  returns?: string;
                  /** @description One paragraph: the situation this workflow is for, and what it is not for */
                  when_to_use: string;
                };
              };
              description: string | null;
              id: string;
              name: string;
              published_at: string | null;
              /** @enum {string} */
              status: 'draft' | 'published';
              trigger_type: string;
              /** Format: date-time */
              updated_at: string;
              warnings?: {
                code: string;
                message: string;
                path: string;
              }[];
            };
          };
        };
        /** @description Default Response */
        400: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              error: {
                /** @enum {string} */
                code:
                  | 'unauthorized'
                  | 'forbidden'
                  | 'webhook_secret_missing'
                  | 'webhook_secret_invalid'
                  | 'not_found'
                  | 'invalid_request'
                  | 'payload_too_large'
                  | 'unsupported_media_type'
                  | 'invalid_trigger_type'
                  | 'missing_trigger_config'
                  | 'unknown_trigger_config'
                  | 'invalid_cron'
                  | 'dangling_entry'
                  | 'duplicate_node_id'
                  | 'invalid_node_type'
                  | 'missing_required_param'
                  | 'unknown_param'
                  | 'invalid_param_type'
                  | 'invalid_enum_value'
                  | 'invalid_output_schema'
                  | 'invalid_edge'
                  | 'dangling_reference'
                  | 'invalid_template'
                  | 'invalid_secret_ref'
                  | 'invalid_usage'
                  | 'invalid_input_schema'
                  | 'workflow_already_exists'
                  | 'workflow_changed'
                  | 'workflow_not_published'
                  | 'idempotency_key_reused'
                  | 'approval_already_decided'
                  | 'run_already_terminal'
                  | 'run_not_finished'
                  | 'bulk_action_active'
                  | 'bulk_count_changed'
                  | 'retention_unavailable'
                  | 'feature_disabled'
                  | 'rate_limited'
                  | 'queue_full'
                  | 'range_too_large'
                  | 'compile_failed'
                  | 'compile_upstream_failed'
                  | 'secrets_unavailable'
                  | 'secret_missing'
                  | 'webhook_signature_missing'
                  | 'webhook_signature_invalid'
                  | 'database_unavailable'
                  | 'database_busy'
                  | 'draining'
                  | 'internal_error';
                details?: {
                  code: string;
                  message: string;
                  path: string;
                }[];
                message: string;
              };
            };
          };
        };
        /** @description Default Response */
        401: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              error: {
                /** @enum {string} */
                code:
                  | 'unauthorized'
                  | 'forbidden'
                  | 'webhook_secret_missing'
                  | 'webhook_secret_invalid'
                  | 'not_found'
                  | 'invalid_request'
                  | 'payload_too_large'
                  | 'unsupported_media_type'
                  | 'invalid_trigger_type'
                  | 'missing_trigger_config'
                  | 'unknown_trigger_config'
                  | 'invalid_cron'
                  | 'dangling_entry'
                  | 'duplicate_node_id'
                  | 'invalid_node_type'
                  | 'missing_required_param'
                  | 'unknown_param'
                  | 'invalid_param_type'
                  | 'invalid_enum_value'
                  | 'invalid_output_schema'
                  | 'invalid_edge'
                  | 'dangling_reference'
                  | 'invalid_template'
                  | 'invalid_secret_ref'
                  | 'invalid_usage'
                  | 'invalid_input_schema'
                  | 'workflow_already_exists'
                  | 'workflow_changed'
                  | 'workflow_not_published'
                  | 'idempotency_key_reused'
                  | 'approval_already_decided'
                  | 'run_already_terminal'
                  | 'run_not_finished'
                  | 'bulk_action_active'
                  | 'bulk_count_changed'
                  | 'retention_unavailable'
                  | 'feature_disabled'
                  | 'rate_limited'
                  | 'queue_full'
                  | 'range_too_large'
                  | 'compile_failed'
                  | 'compile_upstream_failed'
                  | 'secrets_unavailable'
                  | 'secret_missing'
                  | 'webhook_signature_missing'
                  | 'webhook_signature_invalid'
                  | 'database_unavailable'
                  | 'database_busy'
                  | 'draining'
                  | 'internal_error';
                details?: {
                  code: string;
                  message: string;
                  path: string;
                }[];
                message: string;
              };
            };
          };
        };
        /** @description Default Response */
        404: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              error: {
                /** @enum {string} */
                code:
                  | 'unauthorized'
                  | 'forbidden'
                  | 'webhook_secret_missing'
                  | 'webhook_secret_invalid'
                  | 'not_found'
                  | 'invalid_request'
                  | 'payload_too_large'
                  | 'unsupported_media_type'
                  | 'invalid_trigger_type'
                  | 'missing_trigger_config'
                  | 'unknown_trigger_config'
                  | 'invalid_cron'
                  | 'dangling_entry'
                  | 'duplicate_node_id'
                  | 'invalid_node_type'
                  | 'missing_required_param'
                  | 'unknown_param'
                  | 'invalid_param_type'
                  | 'invalid_enum_value'
                  | 'invalid_output_schema'
                  | 'invalid_edge'
                  | 'dangling_reference'
                  | 'invalid_template'
                  | 'invalid_secret_ref'
                  | 'invalid_usage'
                  | 'invalid_input_schema'
                  | 'workflow_already_exists'
                  | 'workflow_changed'
                  | 'workflow_not_published'
                  | 'idempotency_key_reused'
                  | 'approval_already_decided'
                  | 'run_already_terminal'
                  | 'run_not_finished'
                  | 'bulk_action_active'
                  | 'bulk_count_changed'
                  | 'retention_unavailable'
                  | 'feature_disabled'
                  | 'rate_limited'
                  | 'queue_full'
                  | 'range_too_large'
                  | 'compile_failed'
                  | 'compile_upstream_failed'
                  | 'secrets_unavailable'
                  | 'secret_missing'
                  | 'webhook_signature_missing'
                  | 'webhook_signature_invalid'
                  | 'database_unavailable'
                  | 'database_busy'
                  | 'draining'
                  | 'internal_error';
                details?: {
                  code: string;
                  message: string;
                  path: string;
                }[];
                message: string;
              };
            };
          };
        };
        /** @description Default Response */
        409: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              error: {
                /** @enum {string} */
                code:
                  | 'unauthorized'
                  | 'forbidden'
                  | 'webhook_secret_missing'
                  | 'webhook_secret_invalid'
                  | 'not_found'
                  | 'invalid_request'
                  | 'payload_too_large'
                  | 'unsupported_media_type'
                  | 'invalid_trigger_type'
                  | 'missing_trigger_config'
                  | 'unknown_trigger_config'
                  | 'invalid_cron'
                  | 'dangling_entry'
                  | 'duplicate_node_id'
                  | 'invalid_node_type'
                  | 'missing_required_param'
                  | 'unknown_param'
                  | 'invalid_param_type'
                  | 'invalid_enum_value'
                  | 'invalid_output_schema'
                  | 'invalid_edge'
                  | 'dangling_reference'
                  | 'invalid_template'
                  | 'invalid_secret_ref'
                  | 'invalid_usage'
                  | 'invalid_input_schema'
                  | 'workflow_already_exists'
                  | 'workflow_changed'
                  | 'workflow_not_published'
                  | 'idempotency_key_reused'
                  | 'approval_already_decided'
                  | 'run_already_terminal'
                  | 'run_not_finished'
                  | 'bulk_action_active'
                  | 'bulk_count_changed'
                  | 'retention_unavailable'
                  | 'feature_disabled'
                  | 'rate_limited'
                  | 'queue_full'
                  | 'range_too_large'
                  | 'compile_failed'
                  | 'compile_upstream_failed'
                  | 'secrets_unavailable'
                  | 'secret_missing'
                  | 'webhook_signature_missing'
                  | 'webhook_signature_invalid'
                  | 'database_unavailable'
                  | 'database_busy'
                  | 'draining'
                  | 'internal_error';
                details?: {
                  code: string;
                  message: string;
                  path: string;
                }[];
                message: string;
              };
            };
          };
        };
        /** @description Default Response */
        413: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              error: {
                /** @enum {string} */
                code:
                  | 'unauthorized'
                  | 'forbidden'
                  | 'webhook_secret_missing'
                  | 'webhook_secret_invalid'
                  | 'not_found'
                  | 'invalid_request'
                  | 'payload_too_large'
                  | 'unsupported_media_type'
                  | 'invalid_trigger_type'
                  | 'missing_trigger_config'
                  | 'unknown_trigger_config'
                  | 'invalid_cron'
                  | 'dangling_entry'
                  | 'duplicate_node_id'
                  | 'invalid_node_type'
                  | 'missing_required_param'
                  | 'unknown_param'
                  | 'invalid_param_type'
                  | 'invalid_enum_value'
                  | 'invalid_output_schema'
                  | 'invalid_edge'
                  | 'dangling_reference'
                  | 'invalid_template'
                  | 'invalid_secret_ref'
                  | 'invalid_usage'
                  | 'invalid_input_schema'
                  | 'workflow_already_exists'
                  | 'workflow_changed'
                  | 'workflow_not_published'
                  | 'idempotency_key_reused'
                  | 'approval_already_decided'
                  | 'run_already_terminal'
                  | 'run_not_finished'
                  | 'bulk_action_active'
                  | 'bulk_count_changed'
                  | 'retention_unavailable'
                  | 'feature_disabled'
                  | 'rate_limited'
                  | 'queue_full'
                  | 'range_too_large'
                  | 'compile_failed'
                  | 'compile_upstream_failed'
                  | 'secrets_unavailable'
                  | 'secret_missing'
                  | 'webhook_signature_missing'
                  | 'webhook_signature_invalid'
                  | 'database_unavailable'
                  | 'database_busy'
                  | 'draining'
                  | 'internal_error';
                details?: {
                  code: string;
                  message: string;
                  path: string;
                }[];
                message: string;
              };
            };
          };
        };
        /** @description Default Response */
        415: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              error: {
                /** @enum {string} */
                code:
                  | 'unauthorized'
                  | 'forbidden'
                  | 'webhook_secret_missing'
                  | 'webhook_secret_invalid'
                  | 'not_found'
                  | 'invalid_request'
                  | 'payload_too_large'
                  | 'unsupported_media_type'
                  | 'invalid_trigger_type'
                  | 'missing_trigger_config'
                  | 'unknown_trigger_config'
                  | 'invalid_cron'
                  | 'dangling_entry'
                  | 'duplicate_node_id'
                  | 'invalid_node_type'
                  | 'missing_required_param'
                  | 'unknown_param'
                  | 'invalid_param_type'
                  | 'invalid_enum_value'
                  | 'invalid_output_schema'
                  | 'invalid_edge'
                  | 'dangling_reference'
                  | 'invalid_template'
                  | 'invalid_secret_ref'
                  | 'invalid_usage'
                  | 'invalid_input_schema'
                  | 'workflow_already_exists'
                  | 'workflow_changed'
                  | 'workflow_not_published'
                  | 'idempotency_key_reused'
                  | 'approval_already_decided'
                  | 'run_already_terminal'
                  | 'run_not_finished'
                  | 'bulk_action_active'
                  | 'bulk_count_changed'
                  | 'retention_unavailable'
                  | 'feature_disabled'
                  | 'rate_limited'
                  | 'queue_full'
                  | 'range_too_large'
                  | 'compile_failed'
                  | 'compile_upstream_failed'
                  | 'secrets_unavailable'
                  | 'secret_missing'
                  | 'webhook_signature_missing'
                  | 'webhook_signature_invalid'
                  | 'database_unavailable'
                  | 'database_busy'
                  | 'draining'
                  | 'internal_error';
                details?: {
                  code: string;
                  message: string;
                  path: string;
                }[];
                message: string;
              };
            };
          };
        };
        /** @description Default Response */
        422: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              error: {
                /** @enum {string} */
                code:
                  | 'unauthorized'
                  | 'forbidden'
                  | 'webhook_secret_missing'
                  | 'webhook_secret_invalid'
                  | 'not_found'
                  | 'invalid_request'
                  | 'payload_too_large'
                  | 'unsupported_media_type'
                  | 'invalid_trigger_type'
                  | 'missing_trigger_config'
                  | 'unknown_trigger_config'
                  | 'invalid_cron'
                  | 'dangling_entry'
                  | 'duplicate_node_id'
                  | 'invalid_node_type'
                  | 'missing_required_param'
                  | 'unknown_param'
                  | 'invalid_param_type'
                  | 'invalid_enum_value'
                  | 'invalid_output_schema'
                  | 'invalid_edge'
                  | 'dangling_reference'
                  | 'invalid_template'
                  | 'invalid_secret_ref'
                  | 'invalid_usage'
                  | 'invalid_input_schema'
                  | 'workflow_already_exists'
                  | 'workflow_changed'
                  | 'workflow_not_published'
                  | 'idempotency_key_reused'
                  | 'approval_already_decided'
                  | 'run_already_terminal'
                  | 'run_not_finished'
                  | 'bulk_action_active'
                  | 'bulk_count_changed'
                  | 'retention_unavailable'
                  | 'feature_disabled'
                  | 'rate_limited'
                  | 'queue_full'
                  | 'range_too_large'
                  | 'compile_failed'
                  | 'compile_upstream_failed'
                  | 'secrets_unavailable'
                  | 'secret_missing'
                  | 'webhook_signature_missing'
                  | 'webhook_signature_invalid'
                  | 'database_unavailable'
                  | 'database_busy'
                  | 'draining'
                  | 'internal_error';
                details?: {
                  code: string;
                  message: string;
                  path: string;
                }[];
                message: string;
              };
            };
          };
        };
        /** @description Default Response */
        500: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              error: {
                /** @enum {string} */
                code:
                  | 'unauthorized'
                  | 'forbidden'
                  | 'webhook_secret_missing'
                  | 'webhook_secret_invalid'
                  | 'not_found'
                  | 'invalid_request'
                  | 'payload_too_large'
                  | 'unsupported_media_type'
                  | 'invalid_trigger_type'
                  | 'missing_trigger_config'
                  | 'unknown_trigger_config'
                  | 'invalid_cron'
                  | 'dangling_entry'
                  | 'duplicate_node_id'
                  | 'invalid_node_type'
                  | 'missing_required_param'
                  | 'unknown_param'
                  | 'invalid_param_type'
                  | 'invalid_enum_value'
                  | 'invalid_output_schema'
                  | 'invalid_edge'
                  | 'dangling_reference'
                  | 'invalid_template'
                  | 'invalid_secret_ref'
                  | 'invalid_usage'
                  | 'invalid_input_schema'
                  | 'workflow_already_exists'
                  | 'workflow_changed'
                  | 'workflow_not_published'
                  | 'idempotency_key_reused'
                  | 'approval_already_decided'
                  | 'run_already_terminal'
                  | 'run_not_finished'
                  | 'bulk_action_active'
                  | 'bulk_count_changed'
                  | 'retention_unavailable'
                  | 'feature_disabled'
                  | 'rate_limited'
                  | 'queue_full'
                  | 'range_too_large'
                  | 'compile_failed'
                  | 'compile_upstream_failed'
                  | 'secrets_unavailable'
                  | 'secret_missing'
                  | 'webhook_signature_missing'
                  | 'webhook_signature_invalid'
                  | 'database_unavailable'
                  | 'database_busy'
                  | 'draining'
                  | 'internal_error';
                details?: {
                  code: string;
                  message: string;
                  path: string;
                }[];
                message: string;
              };
            };
          };
        };
        /** @description Default Response */
        503: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              error: {
                /** @enum {string} */
                code:
                  | 'unauthorized'
                  | 'forbidden'
                  | 'webhook_secret_missing'
                  | 'webhook_secret_invalid'
                  | 'not_found'
                  | 'invalid_request'
                  | 'payload_too_large'
                  | 'unsupported_media_type'
                  | 'invalid_trigger_type'
                  | 'missing_trigger_config'
                  | 'unknown_trigger_config'
                  | 'invalid_cron'
                  | 'dangling_entry'
                  | 'duplicate_node_id'
                  | 'invalid_node_type'
                  | 'missing_required_param'
                  | 'unknown_param'
                  | 'invalid_param_type'
                  | 'invalid_enum_value'
                  | 'invalid_output_schema'
                  | 'invalid_edge'
                  | 'dangling_reference'
                  | 'invalid_template'
                  | 'invalid_secret_ref'
                  | 'invalid_usage'
                  | 'invalid_input_schema'
                  | 'workflow_already_exists'
                  | 'workflow_changed'
                  | 'workflow_not_published'
                  | 'idempotency_key_reused'
                  | 'approval_already_decided'
                  | 'run_already_terminal'
                  | 'run_not_finished'
                  | 'bulk_action_active'
                  | 'bulk_count_changed'
                  | 'retention_unavailable'
                  | 'feature_disabled'
                  | 'rate_limited'
                  | 'queue_full'
                  | 'range_too_large'
                  | 'compile_failed'
                  | 'compile_upstream_failed'
                  | 'secrets_unavailable'
                  | 'secret_missing'
                  | 'webhook_signature_missing'
                  | 'webhook_signature_invalid'
                  | 'database_unavailable'
                  | 'database_busy'
                  | 'draining'
                  | 'internal_error';
                details?: {
                  code: string;
                  message: string;
                  path: string;
                }[];
                message: string;
              };
            };
          };
        };
      };
    };
    post?: never;
    delete?: never;
    options?: never;
    head?: never;
    patch?: never;
    trace?: never;
  };
  '/workflows/{workflowId}/diff': {
    parameters: {
      query?: never;
      header?: never;
      path?: never;
      cookie?: never;
    };
    /** @description The structural changes from one version, or the draft, to another: nodes matched by id, secrets redacted. */
    get: {
      parameters: {
        query: {
          /** @description A version number, or draft */
          from: string;
          /** @description A version number, or draft */
          to: string;
        };
        header?: never;
        path: {
          workflowId: string;
        };
        cookie?: never;
      };
      requestBody?: never;
      responses: {
        /** @description Default Response */
        200: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              changes: {
                /** @description The new value, any JSON; absent when removed */
                after?: unknown;
                /** @description The old value, any JSON; absent when added */
                before?: unknown;
                /** @enum {string} */
                kind: 'added' | 'removed' | 'changed';
                path: string[];
              }[];
              from: number | 'draft';
              to: number | 'draft';
              workflow_id: string;
            };
          };
        };
        /** @description Default Response */
        400: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              error: {
                /** @enum {string} */
                code:
                  | 'unauthorized'
                  | 'forbidden'
                  | 'webhook_secret_missing'
                  | 'webhook_secret_invalid'
                  | 'not_found'
                  | 'invalid_request'
                  | 'payload_too_large'
                  | 'unsupported_media_type'
                  | 'invalid_trigger_type'
                  | 'missing_trigger_config'
                  | 'unknown_trigger_config'
                  | 'invalid_cron'
                  | 'dangling_entry'
                  | 'duplicate_node_id'
                  | 'invalid_node_type'
                  | 'missing_required_param'
                  | 'unknown_param'
                  | 'invalid_param_type'
                  | 'invalid_enum_value'
                  | 'invalid_output_schema'
                  | 'invalid_edge'
                  | 'dangling_reference'
                  | 'invalid_template'
                  | 'invalid_secret_ref'
                  | 'invalid_usage'
                  | 'invalid_input_schema'
                  | 'workflow_already_exists'
                  | 'workflow_changed'
                  | 'workflow_not_published'
                  | 'idempotency_key_reused'
                  | 'approval_already_decided'
                  | 'run_already_terminal'
                  | 'run_not_finished'
                  | 'bulk_action_active'
                  | 'bulk_count_changed'
                  | 'retention_unavailable'
                  | 'feature_disabled'
                  | 'rate_limited'
                  | 'queue_full'
                  | 'range_too_large'
                  | 'compile_failed'
                  | 'compile_upstream_failed'
                  | 'secrets_unavailable'
                  | 'secret_missing'
                  | 'webhook_signature_missing'
                  | 'webhook_signature_invalid'
                  | 'database_unavailable'
                  | 'database_busy'
                  | 'draining'
                  | 'internal_error';
                details?: {
                  code: string;
                  message: string;
                  path: string;
                }[];
                message: string;
              };
            };
          };
        };
        /** @description Default Response */
        401: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              error: {
                /** @enum {string} */
                code:
                  | 'unauthorized'
                  | 'forbidden'
                  | 'webhook_secret_missing'
                  | 'webhook_secret_invalid'
                  | 'not_found'
                  | 'invalid_request'
                  | 'payload_too_large'
                  | 'unsupported_media_type'
                  | 'invalid_trigger_type'
                  | 'missing_trigger_config'
                  | 'unknown_trigger_config'
                  | 'invalid_cron'
                  | 'dangling_entry'
                  | 'duplicate_node_id'
                  | 'invalid_node_type'
                  | 'missing_required_param'
                  | 'unknown_param'
                  | 'invalid_param_type'
                  | 'invalid_enum_value'
                  | 'invalid_output_schema'
                  | 'invalid_edge'
                  | 'dangling_reference'
                  | 'invalid_template'
                  | 'invalid_secret_ref'
                  | 'invalid_usage'
                  | 'invalid_input_schema'
                  | 'workflow_already_exists'
                  | 'workflow_changed'
                  | 'workflow_not_published'
                  | 'idempotency_key_reused'
                  | 'approval_already_decided'
                  | 'run_already_terminal'
                  | 'run_not_finished'
                  | 'bulk_action_active'
                  | 'bulk_count_changed'
                  | 'retention_unavailable'
                  | 'feature_disabled'
                  | 'rate_limited'
                  | 'queue_full'
                  | 'range_too_large'
                  | 'compile_failed'
                  | 'compile_upstream_failed'
                  | 'secrets_unavailable'
                  | 'secret_missing'
                  | 'webhook_signature_missing'
                  | 'webhook_signature_invalid'
                  | 'database_unavailable'
                  | 'database_busy'
                  | 'draining'
                  | 'internal_error';
                details?: {
                  code: string;
                  message: string;
                  path: string;
                }[];
                message: string;
              };
            };
          };
        };
        /** @description Default Response */
        403: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              error: {
                /** @enum {string} */
                code:
                  | 'unauthorized'
                  | 'forbidden'
                  | 'webhook_secret_missing'
                  | 'webhook_secret_invalid'
                  | 'not_found'
                  | 'invalid_request'
                  | 'payload_too_large'
                  | 'unsupported_media_type'
                  | 'invalid_trigger_type'
                  | 'missing_trigger_config'
                  | 'unknown_trigger_config'
                  | 'invalid_cron'
                  | 'dangling_entry'
                  | 'duplicate_node_id'
                  | 'invalid_node_type'
                  | 'missing_required_param'
                  | 'unknown_param'
                  | 'invalid_param_type'
                  | 'invalid_enum_value'
                  | 'invalid_output_schema'
                  | 'invalid_edge'
                  | 'dangling_reference'
                  | 'invalid_template'
                  | 'invalid_secret_ref'
                  | 'invalid_usage'
                  | 'invalid_input_schema'
                  | 'workflow_already_exists'
                  | 'workflow_changed'
                  | 'workflow_not_published'
                  | 'idempotency_key_reused'
                  | 'approval_already_decided'
                  | 'run_already_terminal'
                  | 'run_not_finished'
                  | 'bulk_action_active'
                  | 'bulk_count_changed'
                  | 'retention_unavailable'
                  | 'feature_disabled'
                  | 'rate_limited'
                  | 'queue_full'
                  | 'range_too_large'
                  | 'compile_failed'
                  | 'compile_upstream_failed'
                  | 'secrets_unavailable'
                  | 'secret_missing'
                  | 'webhook_signature_missing'
                  | 'webhook_signature_invalid'
                  | 'database_unavailable'
                  | 'database_busy'
                  | 'draining'
                  | 'internal_error';
                details?: {
                  code: string;
                  message: string;
                  path: string;
                }[];
                message: string;
              };
            };
          };
        };
        /** @description Default Response */
        404: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              error: {
                /** @enum {string} */
                code:
                  | 'unauthorized'
                  | 'forbidden'
                  | 'webhook_secret_missing'
                  | 'webhook_secret_invalid'
                  | 'not_found'
                  | 'invalid_request'
                  | 'payload_too_large'
                  | 'unsupported_media_type'
                  | 'invalid_trigger_type'
                  | 'missing_trigger_config'
                  | 'unknown_trigger_config'
                  | 'invalid_cron'
                  | 'dangling_entry'
                  | 'duplicate_node_id'
                  | 'invalid_node_type'
                  | 'missing_required_param'
                  | 'unknown_param'
                  | 'invalid_param_type'
                  | 'invalid_enum_value'
                  | 'invalid_output_schema'
                  | 'invalid_edge'
                  | 'dangling_reference'
                  | 'invalid_template'
                  | 'invalid_secret_ref'
                  | 'invalid_usage'
                  | 'invalid_input_schema'
                  | 'workflow_already_exists'
                  | 'workflow_changed'
                  | 'workflow_not_published'
                  | 'idempotency_key_reused'
                  | 'approval_already_decided'
                  | 'run_already_terminal'
                  | 'run_not_finished'
                  | 'bulk_action_active'
                  | 'bulk_count_changed'
                  | 'retention_unavailable'
                  | 'feature_disabled'
                  | 'rate_limited'
                  | 'queue_full'
                  | 'range_too_large'
                  | 'compile_failed'
                  | 'compile_upstream_failed'
                  | 'secrets_unavailable'
                  | 'secret_missing'
                  | 'webhook_signature_missing'
                  | 'webhook_signature_invalid'
                  | 'database_unavailable'
                  | 'database_busy'
                  | 'draining'
                  | 'internal_error';
                details?: {
                  code: string;
                  message: string;
                  path: string;
                }[];
                message: string;
              };
            };
          };
        };
        /** @description Default Response */
        500: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              error: {
                /** @enum {string} */
                code:
                  | 'unauthorized'
                  | 'forbidden'
                  | 'webhook_secret_missing'
                  | 'webhook_secret_invalid'
                  | 'not_found'
                  | 'invalid_request'
                  | 'payload_too_large'
                  | 'unsupported_media_type'
                  | 'invalid_trigger_type'
                  | 'missing_trigger_config'
                  | 'unknown_trigger_config'
                  | 'invalid_cron'
                  | 'dangling_entry'
                  | 'duplicate_node_id'
                  | 'invalid_node_type'
                  | 'missing_required_param'
                  | 'unknown_param'
                  | 'invalid_param_type'
                  | 'invalid_enum_value'
                  | 'invalid_output_schema'
                  | 'invalid_edge'
                  | 'dangling_reference'
                  | 'invalid_template'
                  | 'invalid_secret_ref'
                  | 'invalid_usage'
                  | 'invalid_input_schema'
                  | 'workflow_already_exists'
                  | 'workflow_changed'
                  | 'workflow_not_published'
                  | 'idempotency_key_reused'
                  | 'approval_already_decided'
                  | 'run_already_terminal'
                  | 'run_not_finished'
                  | 'bulk_action_active'
                  | 'bulk_count_changed'
                  | 'retention_unavailable'
                  | 'feature_disabled'
                  | 'rate_limited'
                  | 'queue_full'
                  | 'range_too_large'
                  | 'compile_failed'
                  | 'compile_upstream_failed'
                  | 'secrets_unavailable'
                  | 'secret_missing'
                  | 'webhook_signature_missing'
                  | 'webhook_signature_invalid'
                  | 'database_unavailable'
                  | 'database_busy'
                  | 'draining'
                  | 'internal_error';
                details?: {
                  code: string;
                  message: string;
                  path: string;
                }[];
                message: string;
              };
            };
          };
        };
        /** @description Default Response */
        503: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              error: {
                /** @enum {string} */
                code:
                  | 'unauthorized'
                  | 'forbidden'
                  | 'webhook_secret_missing'
                  | 'webhook_secret_invalid'
                  | 'not_found'
                  | 'invalid_request'
                  | 'payload_too_large'
                  | 'unsupported_media_type'
                  | 'invalid_trigger_type'
                  | 'missing_trigger_config'
                  | 'unknown_trigger_config'
                  | 'invalid_cron'
                  | 'dangling_entry'
                  | 'duplicate_node_id'
                  | 'invalid_node_type'
                  | 'missing_required_param'
                  | 'unknown_param'
                  | 'invalid_param_type'
                  | 'invalid_enum_value'
                  | 'invalid_output_schema'
                  | 'invalid_edge'
                  | 'dangling_reference'
                  | 'invalid_template'
                  | 'invalid_secret_ref'
                  | 'invalid_usage'
                  | 'invalid_input_schema'
                  | 'workflow_already_exists'
                  | 'workflow_changed'
                  | 'workflow_not_published'
                  | 'idempotency_key_reused'
                  | 'approval_already_decided'
                  | 'run_already_terminal'
                  | 'run_not_finished'
                  | 'bulk_action_active'
                  | 'bulk_count_changed'
                  | 'retention_unavailable'
                  | 'feature_disabled'
                  | 'rate_limited'
                  | 'queue_full'
                  | 'range_too_large'
                  | 'compile_failed'
                  | 'compile_upstream_failed'
                  | 'secrets_unavailable'
                  | 'secret_missing'
                  | 'webhook_signature_missing'
                  | 'webhook_signature_invalid'
                  | 'database_unavailable'
                  | 'database_busy'
                  | 'draining'
                  | 'internal_error';
                details?: {
                  code: string;
                  message: string;
                  path: string;
                }[];
                message: string;
              };
            };
          };
        };
      };
    };
    put?: never;
    post?: never;
    delete?: never;
    options?: never;
    head?: never;
    patch?: never;
    trace?: never;
  };
  '/workflows/{workflowId}/publish': {
    parameters: {
      query?: never;
      header?: never;
      path?: never;
      cookie?: never;
    };
    get?: never;
    put?: never;
    post: {
      parameters: {
        query?: never;
        header?: never;
        path: {
          workflowId: string;
        };
        cookie?: never;
      };
      requestBody: {
        content: {
          'application/json': Record<string, never> | null;
        };
      };
      responses: {
        /** @description Default Response */
        200: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              /** Format: date-time */
              created_at: string;
              definition: {
                description?: string;
                entry: string;
                id: string;
                limits: {
                  max_ai_tokens?: number;
                  max_steps: number;
                  timeout_seconds?: number;
                };
                name: string;
                nodes: {
                  id: string;
                  next?: string | null;
                  on_false?: string | null;
                  on_true?: string | null;
                  params?: {
                    [key: string]: unknown;
                  };
                  type: string;
                }[];
                trigger: {
                  catch_up?: string;
                  cron?: string;
                  dedupe?: boolean;
                  overlap?: string;
                  priority?: string;
                  /** @enum {string} */
                  secret?: '[Redacted]';
                  signing_secret?: string;
                  timezone?: string;
                  type: string;
                };
                usage?: {
                  /** @description Sample inputs; each must match input_schema */
                  examples?: {
                    input: {
                      [key: string]: unknown;
                    };
                    name: string;
                  }[];
                  /** @description JSON Schema (draft 2020-12) for `trigger.body`, at most 8 KiB: an object root, and only type, properties, required, additionalProperties, items, enum and const of scalars, format (date, time, date-time, duration, email, hostname, ipv4, ipv6, uri, uuid), size and number limits, title, description and $comment; up to 16 levels, 100 properties and 100 enum values per subschema */
                  input_schema?: {
                    [key: string]: unknown;
                  };
                  /** @description What a finished run produces or changes */
                  returns?: string;
                  /** @description One paragraph: the situation this workflow is for, and what it is not for */
                  when_to_use: string;
                };
              };
              description: string | null;
              id: string;
              name: string;
              published_at: string | null;
              /** @enum {string} */
              status: 'draft' | 'published';
              trigger_type: string;
              /** Format: date-time */
              updated_at: string;
              warnings?: {
                code: string;
                message: string;
                path: string;
              }[];
            };
          };
        };
        /** @description Default Response */
        400: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              error: {
                /** @enum {string} */
                code:
                  | 'unauthorized'
                  | 'forbidden'
                  | 'webhook_secret_missing'
                  | 'webhook_secret_invalid'
                  | 'not_found'
                  | 'invalid_request'
                  | 'payload_too_large'
                  | 'unsupported_media_type'
                  | 'invalid_trigger_type'
                  | 'missing_trigger_config'
                  | 'unknown_trigger_config'
                  | 'invalid_cron'
                  | 'dangling_entry'
                  | 'duplicate_node_id'
                  | 'invalid_node_type'
                  | 'missing_required_param'
                  | 'unknown_param'
                  | 'invalid_param_type'
                  | 'invalid_enum_value'
                  | 'invalid_output_schema'
                  | 'invalid_edge'
                  | 'dangling_reference'
                  | 'invalid_template'
                  | 'invalid_secret_ref'
                  | 'invalid_usage'
                  | 'invalid_input_schema'
                  | 'workflow_already_exists'
                  | 'workflow_changed'
                  | 'workflow_not_published'
                  | 'idempotency_key_reused'
                  | 'approval_already_decided'
                  | 'run_already_terminal'
                  | 'run_not_finished'
                  | 'bulk_action_active'
                  | 'bulk_count_changed'
                  | 'retention_unavailable'
                  | 'feature_disabled'
                  | 'rate_limited'
                  | 'queue_full'
                  | 'range_too_large'
                  | 'compile_failed'
                  | 'compile_upstream_failed'
                  | 'secrets_unavailable'
                  | 'secret_missing'
                  | 'webhook_signature_missing'
                  | 'webhook_signature_invalid'
                  | 'database_unavailable'
                  | 'database_busy'
                  | 'draining'
                  | 'internal_error';
                details?: {
                  code: string;
                  message: string;
                  path: string;
                }[];
                message: string;
              };
            };
          };
        };
        /** @description Default Response */
        401: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              error: {
                /** @enum {string} */
                code:
                  | 'unauthorized'
                  | 'forbidden'
                  | 'webhook_secret_missing'
                  | 'webhook_secret_invalid'
                  | 'not_found'
                  | 'invalid_request'
                  | 'payload_too_large'
                  | 'unsupported_media_type'
                  | 'invalid_trigger_type'
                  | 'missing_trigger_config'
                  | 'unknown_trigger_config'
                  | 'invalid_cron'
                  | 'dangling_entry'
                  | 'duplicate_node_id'
                  | 'invalid_node_type'
                  | 'missing_required_param'
                  | 'unknown_param'
                  | 'invalid_param_type'
                  | 'invalid_enum_value'
                  | 'invalid_output_schema'
                  | 'invalid_edge'
                  | 'dangling_reference'
                  | 'invalid_template'
                  | 'invalid_secret_ref'
                  | 'invalid_usage'
                  | 'invalid_input_schema'
                  | 'workflow_already_exists'
                  | 'workflow_changed'
                  | 'workflow_not_published'
                  | 'idempotency_key_reused'
                  | 'approval_already_decided'
                  | 'run_already_terminal'
                  | 'run_not_finished'
                  | 'bulk_action_active'
                  | 'bulk_count_changed'
                  | 'retention_unavailable'
                  | 'feature_disabled'
                  | 'rate_limited'
                  | 'queue_full'
                  | 'range_too_large'
                  | 'compile_failed'
                  | 'compile_upstream_failed'
                  | 'secrets_unavailable'
                  | 'secret_missing'
                  | 'webhook_signature_missing'
                  | 'webhook_signature_invalid'
                  | 'database_unavailable'
                  | 'database_busy'
                  | 'draining'
                  | 'internal_error';
                details?: {
                  code: string;
                  message: string;
                  path: string;
                }[];
                message: string;
              };
            };
          };
        };
        /** @description Default Response */
        404: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              error: {
                /** @enum {string} */
                code:
                  | 'unauthorized'
                  | 'forbidden'
                  | 'webhook_secret_missing'
                  | 'webhook_secret_invalid'
                  | 'not_found'
                  | 'invalid_request'
                  | 'payload_too_large'
                  | 'unsupported_media_type'
                  | 'invalid_trigger_type'
                  | 'missing_trigger_config'
                  | 'unknown_trigger_config'
                  | 'invalid_cron'
                  | 'dangling_entry'
                  | 'duplicate_node_id'
                  | 'invalid_node_type'
                  | 'missing_required_param'
                  | 'unknown_param'
                  | 'invalid_param_type'
                  | 'invalid_enum_value'
                  | 'invalid_output_schema'
                  | 'invalid_edge'
                  | 'dangling_reference'
                  | 'invalid_template'
                  | 'invalid_secret_ref'
                  | 'invalid_usage'
                  | 'invalid_input_schema'
                  | 'workflow_already_exists'
                  | 'workflow_changed'
                  | 'workflow_not_published'
                  | 'idempotency_key_reused'
                  | 'approval_already_decided'
                  | 'run_already_terminal'
                  | 'run_not_finished'
                  | 'bulk_action_active'
                  | 'bulk_count_changed'
                  | 'retention_unavailable'
                  | 'feature_disabled'
                  | 'rate_limited'
                  | 'queue_full'
                  | 'range_too_large'
                  | 'compile_failed'
                  | 'compile_upstream_failed'
                  | 'secrets_unavailable'
                  | 'secret_missing'
                  | 'webhook_signature_missing'
                  | 'webhook_signature_invalid'
                  | 'database_unavailable'
                  | 'database_busy'
                  | 'draining'
                  | 'internal_error';
                details?: {
                  code: string;
                  message: string;
                  path: string;
                }[];
                message: string;
              };
            };
          };
        };
        /** @description Default Response */
        409: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              error: {
                /** @enum {string} */
                code:
                  | 'unauthorized'
                  | 'forbidden'
                  | 'webhook_secret_missing'
                  | 'webhook_secret_invalid'
                  | 'not_found'
                  | 'invalid_request'
                  | 'payload_too_large'
                  | 'unsupported_media_type'
                  | 'invalid_trigger_type'
                  | 'missing_trigger_config'
                  | 'unknown_trigger_config'
                  | 'invalid_cron'
                  | 'dangling_entry'
                  | 'duplicate_node_id'
                  | 'invalid_node_type'
                  | 'missing_required_param'
                  | 'unknown_param'
                  | 'invalid_param_type'
                  | 'invalid_enum_value'
                  | 'invalid_output_schema'
                  | 'invalid_edge'
                  | 'dangling_reference'
                  | 'invalid_template'
                  | 'invalid_secret_ref'
                  | 'invalid_usage'
                  | 'invalid_input_schema'
                  | 'workflow_already_exists'
                  | 'workflow_changed'
                  | 'workflow_not_published'
                  | 'idempotency_key_reused'
                  | 'approval_already_decided'
                  | 'run_already_terminal'
                  | 'run_not_finished'
                  | 'bulk_action_active'
                  | 'bulk_count_changed'
                  | 'retention_unavailable'
                  | 'feature_disabled'
                  | 'rate_limited'
                  | 'queue_full'
                  | 'range_too_large'
                  | 'compile_failed'
                  | 'compile_upstream_failed'
                  | 'secrets_unavailable'
                  | 'secret_missing'
                  | 'webhook_signature_missing'
                  | 'webhook_signature_invalid'
                  | 'database_unavailable'
                  | 'database_busy'
                  | 'draining'
                  | 'internal_error';
                details?: {
                  code: string;
                  message: string;
                  path: string;
                }[];
                message: string;
              };
            };
          };
        };
        /** @description Default Response */
        413: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              error: {
                /** @enum {string} */
                code:
                  | 'unauthorized'
                  | 'forbidden'
                  | 'webhook_secret_missing'
                  | 'webhook_secret_invalid'
                  | 'not_found'
                  | 'invalid_request'
                  | 'payload_too_large'
                  | 'unsupported_media_type'
                  | 'invalid_trigger_type'
                  | 'missing_trigger_config'
                  | 'unknown_trigger_config'
                  | 'invalid_cron'
                  | 'dangling_entry'
                  | 'duplicate_node_id'
                  | 'invalid_node_type'
                  | 'missing_required_param'
                  | 'unknown_param'
                  | 'invalid_param_type'
                  | 'invalid_enum_value'
                  | 'invalid_output_schema'
                  | 'invalid_edge'
                  | 'dangling_reference'
                  | 'invalid_template'
                  | 'invalid_secret_ref'
                  | 'invalid_usage'
                  | 'invalid_input_schema'
                  | 'workflow_already_exists'
                  | 'workflow_changed'
                  | 'workflow_not_published'
                  | 'idempotency_key_reused'
                  | 'approval_already_decided'
                  | 'run_already_terminal'
                  | 'run_not_finished'
                  | 'bulk_action_active'
                  | 'bulk_count_changed'
                  | 'retention_unavailable'
                  | 'feature_disabled'
                  | 'rate_limited'
                  | 'queue_full'
                  | 'range_too_large'
                  | 'compile_failed'
                  | 'compile_upstream_failed'
                  | 'secrets_unavailable'
                  | 'secret_missing'
                  | 'webhook_signature_missing'
                  | 'webhook_signature_invalid'
                  | 'database_unavailable'
                  | 'database_busy'
                  | 'draining'
                  | 'internal_error';
                details?: {
                  code: string;
                  message: string;
                  path: string;
                }[];
                message: string;
              };
            };
          };
        };
        /** @description Default Response */
        415: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              error: {
                /** @enum {string} */
                code:
                  | 'unauthorized'
                  | 'forbidden'
                  | 'webhook_secret_missing'
                  | 'webhook_secret_invalid'
                  | 'not_found'
                  | 'invalid_request'
                  | 'payload_too_large'
                  | 'unsupported_media_type'
                  | 'invalid_trigger_type'
                  | 'missing_trigger_config'
                  | 'unknown_trigger_config'
                  | 'invalid_cron'
                  | 'dangling_entry'
                  | 'duplicate_node_id'
                  | 'invalid_node_type'
                  | 'missing_required_param'
                  | 'unknown_param'
                  | 'invalid_param_type'
                  | 'invalid_enum_value'
                  | 'invalid_output_schema'
                  | 'invalid_edge'
                  | 'dangling_reference'
                  | 'invalid_template'
                  | 'invalid_secret_ref'
                  | 'invalid_usage'
                  | 'invalid_input_schema'
                  | 'workflow_already_exists'
                  | 'workflow_changed'
                  | 'workflow_not_published'
                  | 'idempotency_key_reused'
                  | 'approval_already_decided'
                  | 'run_already_terminal'
                  | 'run_not_finished'
                  | 'bulk_action_active'
                  | 'bulk_count_changed'
                  | 'retention_unavailable'
                  | 'feature_disabled'
                  | 'rate_limited'
                  | 'queue_full'
                  | 'range_too_large'
                  | 'compile_failed'
                  | 'compile_upstream_failed'
                  | 'secrets_unavailable'
                  | 'secret_missing'
                  | 'webhook_signature_missing'
                  | 'webhook_signature_invalid'
                  | 'database_unavailable'
                  | 'database_busy'
                  | 'draining'
                  | 'internal_error';
                details?: {
                  code: string;
                  message: string;
                  path: string;
                }[];
                message: string;
              };
            };
          };
        };
        /** @description Default Response */
        422: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              error: {
                /** @enum {string} */
                code:
                  | 'unauthorized'
                  | 'forbidden'
                  | 'webhook_secret_missing'
                  | 'webhook_secret_invalid'
                  | 'not_found'
                  | 'invalid_request'
                  | 'payload_too_large'
                  | 'unsupported_media_type'
                  | 'invalid_trigger_type'
                  | 'missing_trigger_config'
                  | 'unknown_trigger_config'
                  | 'invalid_cron'
                  | 'dangling_entry'
                  | 'duplicate_node_id'
                  | 'invalid_node_type'
                  | 'missing_required_param'
                  | 'unknown_param'
                  | 'invalid_param_type'
                  | 'invalid_enum_value'
                  | 'invalid_output_schema'
                  | 'invalid_edge'
                  | 'dangling_reference'
                  | 'invalid_template'
                  | 'invalid_secret_ref'
                  | 'invalid_usage'
                  | 'invalid_input_schema'
                  | 'workflow_already_exists'
                  | 'workflow_changed'
                  | 'workflow_not_published'
                  | 'idempotency_key_reused'
                  | 'approval_already_decided'
                  | 'run_already_terminal'
                  | 'run_not_finished'
                  | 'bulk_action_active'
                  | 'bulk_count_changed'
                  | 'retention_unavailable'
                  | 'feature_disabled'
                  | 'rate_limited'
                  | 'queue_full'
                  | 'range_too_large'
                  | 'compile_failed'
                  | 'compile_upstream_failed'
                  | 'secrets_unavailable'
                  | 'secret_missing'
                  | 'webhook_signature_missing'
                  | 'webhook_signature_invalid'
                  | 'database_unavailable'
                  | 'database_busy'
                  | 'draining'
                  | 'internal_error';
                details?: {
                  code: string;
                  message: string;
                  path: string;
                }[];
                message: string;
              };
            };
          };
        };
        /** @description Default Response */
        500: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              error: {
                /** @enum {string} */
                code:
                  | 'unauthorized'
                  | 'forbidden'
                  | 'webhook_secret_missing'
                  | 'webhook_secret_invalid'
                  | 'not_found'
                  | 'invalid_request'
                  | 'payload_too_large'
                  | 'unsupported_media_type'
                  | 'invalid_trigger_type'
                  | 'missing_trigger_config'
                  | 'unknown_trigger_config'
                  | 'invalid_cron'
                  | 'dangling_entry'
                  | 'duplicate_node_id'
                  | 'invalid_node_type'
                  | 'missing_required_param'
                  | 'unknown_param'
                  | 'invalid_param_type'
                  | 'invalid_enum_value'
                  | 'invalid_output_schema'
                  | 'invalid_edge'
                  | 'dangling_reference'
                  | 'invalid_template'
                  | 'invalid_secret_ref'
                  | 'invalid_usage'
                  | 'invalid_input_schema'
                  | 'workflow_already_exists'
                  | 'workflow_changed'
                  | 'workflow_not_published'
                  | 'idempotency_key_reused'
                  | 'approval_already_decided'
                  | 'run_already_terminal'
                  | 'run_not_finished'
                  | 'bulk_action_active'
                  | 'bulk_count_changed'
                  | 'retention_unavailable'
                  | 'feature_disabled'
                  | 'rate_limited'
                  | 'queue_full'
                  | 'range_too_large'
                  | 'compile_failed'
                  | 'compile_upstream_failed'
                  | 'secrets_unavailable'
                  | 'secret_missing'
                  | 'webhook_signature_missing'
                  | 'webhook_signature_invalid'
                  | 'database_unavailable'
                  | 'database_busy'
                  | 'draining'
                  | 'internal_error';
                details?: {
                  code: string;
                  message: string;
                  path: string;
                }[];
                message: string;
              };
            };
          };
        };
        /** @description Default Response */
        503: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              error: {
                /** @enum {string} */
                code:
                  | 'unauthorized'
                  | 'forbidden'
                  | 'webhook_secret_missing'
                  | 'webhook_secret_invalid'
                  | 'not_found'
                  | 'invalid_request'
                  | 'payload_too_large'
                  | 'unsupported_media_type'
                  | 'invalid_trigger_type'
                  | 'missing_trigger_config'
                  | 'unknown_trigger_config'
                  | 'invalid_cron'
                  | 'dangling_entry'
                  | 'duplicate_node_id'
                  | 'invalid_node_type'
                  | 'missing_required_param'
                  | 'unknown_param'
                  | 'invalid_param_type'
                  | 'invalid_enum_value'
                  | 'invalid_output_schema'
                  | 'invalid_edge'
                  | 'dangling_reference'
                  | 'invalid_template'
                  | 'invalid_secret_ref'
                  | 'invalid_usage'
                  | 'invalid_input_schema'
                  | 'workflow_already_exists'
                  | 'workflow_changed'
                  | 'workflow_not_published'
                  | 'idempotency_key_reused'
                  | 'approval_already_decided'
                  | 'run_already_terminal'
                  | 'run_not_finished'
                  | 'bulk_action_active'
                  | 'bulk_count_changed'
                  | 'retention_unavailable'
                  | 'feature_disabled'
                  | 'rate_limited'
                  | 'queue_full'
                  | 'range_too_large'
                  | 'compile_failed'
                  | 'compile_upstream_failed'
                  | 'secrets_unavailable'
                  | 'secret_missing'
                  | 'webhook_signature_missing'
                  | 'webhook_signature_invalid'
                  | 'database_unavailable'
                  | 'database_busy'
                  | 'draining'
                  | 'internal_error';
                details?: {
                  code: string;
                  message: string;
                  path: string;
                }[];
                message: string;
              };
            };
          };
        };
      };
    };
    delete?: never;
    options?: never;
    head?: never;
    patch?: never;
    trace?: never;
  };
  '/workflows/{workflowId}/schedule': {
    parameters: {
      query?: never;
      header?: never;
      path?: never;
      cookie?: never;
    };
    /** @description The published schedule trigger's state: next and last fire, paused or not. */
    get: {
      parameters: {
        query?: never;
        header?: never;
        path: {
          workflowId: string;
        };
        cookie?: never;
      };
      requestBody?: never;
      responses: {
        /** @description Default Response */
        200: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              /** @enum {string} */
              catch_up: 'once' | 'none';
              /** @description Five fields, read in `timezone` */
              cron: string;
              last_fired_at: string | null;
              /** @description Null once the cron has no further occurrence */
              next_fire_at: string | null;
              /** @enum {string} */
              overlap: 'skip' | 'allow';
              paused: boolean;
              /** @description IANA zone; UTC when the trigger names none */
              timezone: string;
              workflow_id: string;
            };
          };
        };
        /** @description Default Response */
        400: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              error: {
                /** @enum {string} */
                code:
                  | 'unauthorized'
                  | 'forbidden'
                  | 'webhook_secret_missing'
                  | 'webhook_secret_invalid'
                  | 'not_found'
                  | 'invalid_request'
                  | 'payload_too_large'
                  | 'unsupported_media_type'
                  | 'invalid_trigger_type'
                  | 'missing_trigger_config'
                  | 'unknown_trigger_config'
                  | 'invalid_cron'
                  | 'dangling_entry'
                  | 'duplicate_node_id'
                  | 'invalid_node_type'
                  | 'missing_required_param'
                  | 'unknown_param'
                  | 'invalid_param_type'
                  | 'invalid_enum_value'
                  | 'invalid_output_schema'
                  | 'invalid_edge'
                  | 'dangling_reference'
                  | 'invalid_template'
                  | 'invalid_secret_ref'
                  | 'invalid_usage'
                  | 'invalid_input_schema'
                  | 'workflow_already_exists'
                  | 'workflow_changed'
                  | 'workflow_not_published'
                  | 'idempotency_key_reused'
                  | 'approval_already_decided'
                  | 'run_already_terminal'
                  | 'run_not_finished'
                  | 'bulk_action_active'
                  | 'bulk_count_changed'
                  | 'retention_unavailable'
                  | 'feature_disabled'
                  | 'rate_limited'
                  | 'queue_full'
                  | 'range_too_large'
                  | 'compile_failed'
                  | 'compile_upstream_failed'
                  | 'secrets_unavailable'
                  | 'secret_missing'
                  | 'webhook_signature_missing'
                  | 'webhook_signature_invalid'
                  | 'database_unavailable'
                  | 'database_busy'
                  | 'draining'
                  | 'internal_error';
                details?: {
                  code: string;
                  message: string;
                  path: string;
                }[];
                message: string;
              };
            };
          };
        };
        /** @description Default Response */
        401: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              error: {
                /** @enum {string} */
                code:
                  | 'unauthorized'
                  | 'forbidden'
                  | 'webhook_secret_missing'
                  | 'webhook_secret_invalid'
                  | 'not_found'
                  | 'invalid_request'
                  | 'payload_too_large'
                  | 'unsupported_media_type'
                  | 'invalid_trigger_type'
                  | 'missing_trigger_config'
                  | 'unknown_trigger_config'
                  | 'invalid_cron'
                  | 'dangling_entry'
                  | 'duplicate_node_id'
                  | 'invalid_node_type'
                  | 'missing_required_param'
                  | 'unknown_param'
                  | 'invalid_param_type'
                  | 'invalid_enum_value'
                  | 'invalid_output_schema'
                  | 'invalid_edge'
                  | 'dangling_reference'
                  | 'invalid_template'
                  | 'invalid_secret_ref'
                  | 'invalid_usage'
                  | 'invalid_input_schema'
                  | 'workflow_already_exists'
                  | 'workflow_changed'
                  | 'workflow_not_published'
                  | 'idempotency_key_reused'
                  | 'approval_already_decided'
                  | 'run_already_terminal'
                  | 'run_not_finished'
                  | 'bulk_action_active'
                  | 'bulk_count_changed'
                  | 'retention_unavailable'
                  | 'feature_disabled'
                  | 'rate_limited'
                  | 'queue_full'
                  | 'range_too_large'
                  | 'compile_failed'
                  | 'compile_upstream_failed'
                  | 'secrets_unavailable'
                  | 'secret_missing'
                  | 'webhook_signature_missing'
                  | 'webhook_signature_invalid'
                  | 'database_unavailable'
                  | 'database_busy'
                  | 'draining'
                  | 'internal_error';
                details?: {
                  code: string;
                  message: string;
                  path: string;
                }[];
                message: string;
              };
            };
          };
        };
        /** @description Default Response */
        403: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              error: {
                /** @enum {string} */
                code:
                  | 'unauthorized'
                  | 'forbidden'
                  | 'webhook_secret_missing'
                  | 'webhook_secret_invalid'
                  | 'not_found'
                  | 'invalid_request'
                  | 'payload_too_large'
                  | 'unsupported_media_type'
                  | 'invalid_trigger_type'
                  | 'missing_trigger_config'
                  | 'unknown_trigger_config'
                  | 'invalid_cron'
                  | 'dangling_entry'
                  | 'duplicate_node_id'
                  | 'invalid_node_type'
                  | 'missing_required_param'
                  | 'unknown_param'
                  | 'invalid_param_type'
                  | 'invalid_enum_value'
                  | 'invalid_output_schema'
                  | 'invalid_edge'
                  | 'dangling_reference'
                  | 'invalid_template'
                  | 'invalid_secret_ref'
                  | 'invalid_usage'
                  | 'invalid_input_schema'
                  | 'workflow_already_exists'
                  | 'workflow_changed'
                  | 'workflow_not_published'
                  | 'idempotency_key_reused'
                  | 'approval_already_decided'
                  | 'run_already_terminal'
                  | 'run_not_finished'
                  | 'bulk_action_active'
                  | 'bulk_count_changed'
                  | 'retention_unavailable'
                  | 'feature_disabled'
                  | 'rate_limited'
                  | 'queue_full'
                  | 'range_too_large'
                  | 'compile_failed'
                  | 'compile_upstream_failed'
                  | 'secrets_unavailable'
                  | 'secret_missing'
                  | 'webhook_signature_missing'
                  | 'webhook_signature_invalid'
                  | 'database_unavailable'
                  | 'database_busy'
                  | 'draining'
                  | 'internal_error';
                details?: {
                  code: string;
                  message: string;
                  path: string;
                }[];
                message: string;
              };
            };
          };
        };
        /** @description Default Response */
        404: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              error: {
                /** @enum {string} */
                code:
                  | 'unauthorized'
                  | 'forbidden'
                  | 'webhook_secret_missing'
                  | 'webhook_secret_invalid'
                  | 'not_found'
                  | 'invalid_request'
                  | 'payload_too_large'
                  | 'unsupported_media_type'
                  | 'invalid_trigger_type'
                  | 'missing_trigger_config'
                  | 'unknown_trigger_config'
                  | 'invalid_cron'
                  | 'dangling_entry'
                  | 'duplicate_node_id'
                  | 'invalid_node_type'
                  | 'missing_required_param'
                  | 'unknown_param'
                  | 'invalid_param_type'
                  | 'invalid_enum_value'
                  | 'invalid_output_schema'
                  | 'invalid_edge'
                  | 'dangling_reference'
                  | 'invalid_template'
                  | 'invalid_secret_ref'
                  | 'invalid_usage'
                  | 'invalid_input_schema'
                  | 'workflow_already_exists'
                  | 'workflow_changed'
                  | 'workflow_not_published'
                  | 'idempotency_key_reused'
                  | 'approval_already_decided'
                  | 'run_already_terminal'
                  | 'run_not_finished'
                  | 'bulk_action_active'
                  | 'bulk_count_changed'
                  | 'retention_unavailable'
                  | 'feature_disabled'
                  | 'rate_limited'
                  | 'queue_full'
                  | 'range_too_large'
                  | 'compile_failed'
                  | 'compile_upstream_failed'
                  | 'secrets_unavailable'
                  | 'secret_missing'
                  | 'webhook_signature_missing'
                  | 'webhook_signature_invalid'
                  | 'database_unavailable'
                  | 'database_busy'
                  | 'draining'
                  | 'internal_error';
                details?: {
                  code: string;
                  message: string;
                  path: string;
                }[];
                message: string;
              };
            };
          };
        };
        /** @description Default Response */
        500: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              error: {
                /** @enum {string} */
                code:
                  | 'unauthorized'
                  | 'forbidden'
                  | 'webhook_secret_missing'
                  | 'webhook_secret_invalid'
                  | 'not_found'
                  | 'invalid_request'
                  | 'payload_too_large'
                  | 'unsupported_media_type'
                  | 'invalid_trigger_type'
                  | 'missing_trigger_config'
                  | 'unknown_trigger_config'
                  | 'invalid_cron'
                  | 'dangling_entry'
                  | 'duplicate_node_id'
                  | 'invalid_node_type'
                  | 'missing_required_param'
                  | 'unknown_param'
                  | 'invalid_param_type'
                  | 'invalid_enum_value'
                  | 'invalid_output_schema'
                  | 'invalid_edge'
                  | 'dangling_reference'
                  | 'invalid_template'
                  | 'invalid_secret_ref'
                  | 'invalid_usage'
                  | 'invalid_input_schema'
                  | 'workflow_already_exists'
                  | 'workflow_changed'
                  | 'workflow_not_published'
                  | 'idempotency_key_reused'
                  | 'approval_already_decided'
                  | 'run_already_terminal'
                  | 'run_not_finished'
                  | 'bulk_action_active'
                  | 'bulk_count_changed'
                  | 'retention_unavailable'
                  | 'feature_disabled'
                  | 'rate_limited'
                  | 'queue_full'
                  | 'range_too_large'
                  | 'compile_failed'
                  | 'compile_upstream_failed'
                  | 'secrets_unavailable'
                  | 'secret_missing'
                  | 'webhook_signature_missing'
                  | 'webhook_signature_invalid'
                  | 'database_unavailable'
                  | 'database_busy'
                  | 'draining'
                  | 'internal_error';
                details?: {
                  code: string;
                  message: string;
                  path: string;
                }[];
                message: string;
              };
            };
          };
        };
        /** @description Default Response */
        503: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              error: {
                /** @enum {string} */
                code:
                  | 'unauthorized'
                  | 'forbidden'
                  | 'webhook_secret_missing'
                  | 'webhook_secret_invalid'
                  | 'not_found'
                  | 'invalid_request'
                  | 'payload_too_large'
                  | 'unsupported_media_type'
                  | 'invalid_trigger_type'
                  | 'missing_trigger_config'
                  | 'unknown_trigger_config'
                  | 'invalid_cron'
                  | 'dangling_entry'
                  | 'duplicate_node_id'
                  | 'invalid_node_type'
                  | 'missing_required_param'
                  | 'unknown_param'
                  | 'invalid_param_type'
                  | 'invalid_enum_value'
                  | 'invalid_output_schema'
                  | 'invalid_edge'
                  | 'dangling_reference'
                  | 'invalid_template'
                  | 'invalid_secret_ref'
                  | 'invalid_usage'
                  | 'invalid_input_schema'
                  | 'workflow_already_exists'
                  | 'workflow_changed'
                  | 'workflow_not_published'
                  | 'idempotency_key_reused'
                  | 'approval_already_decided'
                  | 'run_already_terminal'
                  | 'run_not_finished'
                  | 'bulk_action_active'
                  | 'bulk_count_changed'
                  | 'retention_unavailable'
                  | 'feature_disabled'
                  | 'rate_limited'
                  | 'queue_full'
                  | 'range_too_large'
                  | 'compile_failed'
                  | 'compile_upstream_failed'
                  | 'secrets_unavailable'
                  | 'secret_missing'
                  | 'webhook_signature_missing'
                  | 'webhook_signature_invalid'
                  | 'database_unavailable'
                  | 'database_busy'
                  | 'draining'
                  | 'internal_error';
                details?: {
                  code: string;
                  message: string;
                  path: string;
                }[];
                message: string;
              };
            };
          };
        };
      };
    };
    put?: never;
    post?: never;
    delete?: never;
    options?: never;
    head?: never;
    patch?: never;
    trace?: never;
  };
  '/workflows/{workflowId}/schedule/pause': {
    parameters: {
      query?: never;
      header?: never;
      path?: never;
      cookie?: never;
    };
    get?: never;
    put?: never;
    /** @description Stops firing until resumed. A publish keeps the pause. */
    post: {
      parameters: {
        query?: never;
        header?: never;
        path: {
          workflowId: string;
        };
        cookie?: never;
      };
      requestBody: {
        content: {
          'application/json': Record<string, never> | null;
        };
      };
      responses: {
        /** @description Default Response */
        200: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              /** @enum {string} */
              catch_up: 'once' | 'none';
              /** @description Five fields, read in `timezone` */
              cron: string;
              last_fired_at: string | null;
              /** @description Null once the cron has no further occurrence */
              next_fire_at: string | null;
              /** @enum {string} */
              overlap: 'skip' | 'allow';
              paused: boolean;
              /** @description IANA zone; UTC when the trigger names none */
              timezone: string;
              workflow_id: string;
            };
          };
        };
        /** @description Default Response */
        400: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              error: {
                /** @enum {string} */
                code:
                  | 'unauthorized'
                  | 'forbidden'
                  | 'webhook_secret_missing'
                  | 'webhook_secret_invalid'
                  | 'not_found'
                  | 'invalid_request'
                  | 'payload_too_large'
                  | 'unsupported_media_type'
                  | 'invalid_trigger_type'
                  | 'missing_trigger_config'
                  | 'unknown_trigger_config'
                  | 'invalid_cron'
                  | 'dangling_entry'
                  | 'duplicate_node_id'
                  | 'invalid_node_type'
                  | 'missing_required_param'
                  | 'unknown_param'
                  | 'invalid_param_type'
                  | 'invalid_enum_value'
                  | 'invalid_output_schema'
                  | 'invalid_edge'
                  | 'dangling_reference'
                  | 'invalid_template'
                  | 'invalid_secret_ref'
                  | 'invalid_usage'
                  | 'invalid_input_schema'
                  | 'workflow_already_exists'
                  | 'workflow_changed'
                  | 'workflow_not_published'
                  | 'idempotency_key_reused'
                  | 'approval_already_decided'
                  | 'run_already_terminal'
                  | 'run_not_finished'
                  | 'bulk_action_active'
                  | 'bulk_count_changed'
                  | 'retention_unavailable'
                  | 'feature_disabled'
                  | 'rate_limited'
                  | 'queue_full'
                  | 'range_too_large'
                  | 'compile_failed'
                  | 'compile_upstream_failed'
                  | 'secrets_unavailable'
                  | 'secret_missing'
                  | 'webhook_signature_missing'
                  | 'webhook_signature_invalid'
                  | 'database_unavailable'
                  | 'database_busy'
                  | 'draining'
                  | 'internal_error';
                details?: {
                  code: string;
                  message: string;
                  path: string;
                }[];
                message: string;
              };
            };
          };
        };
        /** @description Default Response */
        401: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              error: {
                /** @enum {string} */
                code:
                  | 'unauthorized'
                  | 'forbidden'
                  | 'webhook_secret_missing'
                  | 'webhook_secret_invalid'
                  | 'not_found'
                  | 'invalid_request'
                  | 'payload_too_large'
                  | 'unsupported_media_type'
                  | 'invalid_trigger_type'
                  | 'missing_trigger_config'
                  | 'unknown_trigger_config'
                  | 'invalid_cron'
                  | 'dangling_entry'
                  | 'duplicate_node_id'
                  | 'invalid_node_type'
                  | 'missing_required_param'
                  | 'unknown_param'
                  | 'invalid_param_type'
                  | 'invalid_enum_value'
                  | 'invalid_output_schema'
                  | 'invalid_edge'
                  | 'dangling_reference'
                  | 'invalid_template'
                  | 'invalid_secret_ref'
                  | 'invalid_usage'
                  | 'invalid_input_schema'
                  | 'workflow_already_exists'
                  | 'workflow_changed'
                  | 'workflow_not_published'
                  | 'idempotency_key_reused'
                  | 'approval_already_decided'
                  | 'run_already_terminal'
                  | 'run_not_finished'
                  | 'bulk_action_active'
                  | 'bulk_count_changed'
                  | 'retention_unavailable'
                  | 'feature_disabled'
                  | 'rate_limited'
                  | 'queue_full'
                  | 'range_too_large'
                  | 'compile_failed'
                  | 'compile_upstream_failed'
                  | 'secrets_unavailable'
                  | 'secret_missing'
                  | 'webhook_signature_missing'
                  | 'webhook_signature_invalid'
                  | 'database_unavailable'
                  | 'database_busy'
                  | 'draining'
                  | 'internal_error';
                details?: {
                  code: string;
                  message: string;
                  path: string;
                }[];
                message: string;
              };
            };
          };
        };
        /** @description Default Response */
        403: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              error: {
                /** @enum {string} */
                code:
                  | 'unauthorized'
                  | 'forbidden'
                  | 'webhook_secret_missing'
                  | 'webhook_secret_invalid'
                  | 'not_found'
                  | 'invalid_request'
                  | 'payload_too_large'
                  | 'unsupported_media_type'
                  | 'invalid_trigger_type'
                  | 'missing_trigger_config'
                  | 'unknown_trigger_config'
                  | 'invalid_cron'
                  | 'dangling_entry'
                  | 'duplicate_node_id'
                  | 'invalid_node_type'
                  | 'missing_required_param'
                  | 'unknown_param'
                  | 'invalid_param_type'
                  | 'invalid_enum_value'
                  | 'invalid_output_schema'
                  | 'invalid_edge'
                  | 'dangling_reference'
                  | 'invalid_template'
                  | 'invalid_secret_ref'
                  | 'invalid_usage'
                  | 'invalid_input_schema'
                  | 'workflow_already_exists'
                  | 'workflow_changed'
                  | 'workflow_not_published'
                  | 'idempotency_key_reused'
                  | 'approval_already_decided'
                  | 'run_already_terminal'
                  | 'run_not_finished'
                  | 'bulk_action_active'
                  | 'bulk_count_changed'
                  | 'retention_unavailable'
                  | 'feature_disabled'
                  | 'rate_limited'
                  | 'queue_full'
                  | 'range_too_large'
                  | 'compile_failed'
                  | 'compile_upstream_failed'
                  | 'secrets_unavailable'
                  | 'secret_missing'
                  | 'webhook_signature_missing'
                  | 'webhook_signature_invalid'
                  | 'database_unavailable'
                  | 'database_busy'
                  | 'draining'
                  | 'internal_error';
                details?: {
                  code: string;
                  message: string;
                  path: string;
                }[];
                message: string;
              };
            };
          };
        };
        /** @description Default Response */
        404: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              error: {
                /** @enum {string} */
                code:
                  | 'unauthorized'
                  | 'forbidden'
                  | 'webhook_secret_missing'
                  | 'webhook_secret_invalid'
                  | 'not_found'
                  | 'invalid_request'
                  | 'payload_too_large'
                  | 'unsupported_media_type'
                  | 'invalid_trigger_type'
                  | 'missing_trigger_config'
                  | 'unknown_trigger_config'
                  | 'invalid_cron'
                  | 'dangling_entry'
                  | 'duplicate_node_id'
                  | 'invalid_node_type'
                  | 'missing_required_param'
                  | 'unknown_param'
                  | 'invalid_param_type'
                  | 'invalid_enum_value'
                  | 'invalid_output_schema'
                  | 'invalid_edge'
                  | 'dangling_reference'
                  | 'invalid_template'
                  | 'invalid_secret_ref'
                  | 'invalid_usage'
                  | 'invalid_input_schema'
                  | 'workflow_already_exists'
                  | 'workflow_changed'
                  | 'workflow_not_published'
                  | 'idempotency_key_reused'
                  | 'approval_already_decided'
                  | 'run_already_terminal'
                  | 'run_not_finished'
                  | 'bulk_action_active'
                  | 'bulk_count_changed'
                  | 'retention_unavailable'
                  | 'feature_disabled'
                  | 'rate_limited'
                  | 'queue_full'
                  | 'range_too_large'
                  | 'compile_failed'
                  | 'compile_upstream_failed'
                  | 'secrets_unavailable'
                  | 'secret_missing'
                  | 'webhook_signature_missing'
                  | 'webhook_signature_invalid'
                  | 'database_unavailable'
                  | 'database_busy'
                  | 'draining'
                  | 'internal_error';
                details?: {
                  code: string;
                  message: string;
                  path: string;
                }[];
                message: string;
              };
            };
          };
        };
        /** @description Default Response */
        413: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              error: {
                /** @enum {string} */
                code:
                  | 'unauthorized'
                  | 'forbidden'
                  | 'webhook_secret_missing'
                  | 'webhook_secret_invalid'
                  | 'not_found'
                  | 'invalid_request'
                  | 'payload_too_large'
                  | 'unsupported_media_type'
                  | 'invalid_trigger_type'
                  | 'missing_trigger_config'
                  | 'unknown_trigger_config'
                  | 'invalid_cron'
                  | 'dangling_entry'
                  | 'duplicate_node_id'
                  | 'invalid_node_type'
                  | 'missing_required_param'
                  | 'unknown_param'
                  | 'invalid_param_type'
                  | 'invalid_enum_value'
                  | 'invalid_output_schema'
                  | 'invalid_edge'
                  | 'dangling_reference'
                  | 'invalid_template'
                  | 'invalid_secret_ref'
                  | 'invalid_usage'
                  | 'invalid_input_schema'
                  | 'workflow_already_exists'
                  | 'workflow_changed'
                  | 'workflow_not_published'
                  | 'idempotency_key_reused'
                  | 'approval_already_decided'
                  | 'run_already_terminal'
                  | 'run_not_finished'
                  | 'bulk_action_active'
                  | 'bulk_count_changed'
                  | 'retention_unavailable'
                  | 'feature_disabled'
                  | 'rate_limited'
                  | 'queue_full'
                  | 'range_too_large'
                  | 'compile_failed'
                  | 'compile_upstream_failed'
                  | 'secrets_unavailable'
                  | 'secret_missing'
                  | 'webhook_signature_missing'
                  | 'webhook_signature_invalid'
                  | 'database_unavailable'
                  | 'database_busy'
                  | 'draining'
                  | 'internal_error';
                details?: {
                  code: string;
                  message: string;
                  path: string;
                }[];
                message: string;
              };
            };
          };
        };
        /** @description Default Response */
        415: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              error: {
                /** @enum {string} */
                code:
                  | 'unauthorized'
                  | 'forbidden'
                  | 'webhook_secret_missing'
                  | 'webhook_secret_invalid'
                  | 'not_found'
                  | 'invalid_request'
                  | 'payload_too_large'
                  | 'unsupported_media_type'
                  | 'invalid_trigger_type'
                  | 'missing_trigger_config'
                  | 'unknown_trigger_config'
                  | 'invalid_cron'
                  | 'dangling_entry'
                  | 'duplicate_node_id'
                  | 'invalid_node_type'
                  | 'missing_required_param'
                  | 'unknown_param'
                  | 'invalid_param_type'
                  | 'invalid_enum_value'
                  | 'invalid_output_schema'
                  | 'invalid_edge'
                  | 'dangling_reference'
                  | 'invalid_template'
                  | 'invalid_secret_ref'
                  | 'invalid_usage'
                  | 'invalid_input_schema'
                  | 'workflow_already_exists'
                  | 'workflow_changed'
                  | 'workflow_not_published'
                  | 'idempotency_key_reused'
                  | 'approval_already_decided'
                  | 'run_already_terminal'
                  | 'run_not_finished'
                  | 'bulk_action_active'
                  | 'bulk_count_changed'
                  | 'retention_unavailable'
                  | 'feature_disabled'
                  | 'rate_limited'
                  | 'queue_full'
                  | 'range_too_large'
                  | 'compile_failed'
                  | 'compile_upstream_failed'
                  | 'secrets_unavailable'
                  | 'secret_missing'
                  | 'webhook_signature_missing'
                  | 'webhook_signature_invalid'
                  | 'database_unavailable'
                  | 'database_busy'
                  | 'draining'
                  | 'internal_error';
                details?: {
                  code: string;
                  message: string;
                  path: string;
                }[];
                message: string;
              };
            };
          };
        };
        /** @description Default Response */
        500: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              error: {
                /** @enum {string} */
                code:
                  | 'unauthorized'
                  | 'forbidden'
                  | 'webhook_secret_missing'
                  | 'webhook_secret_invalid'
                  | 'not_found'
                  | 'invalid_request'
                  | 'payload_too_large'
                  | 'unsupported_media_type'
                  | 'invalid_trigger_type'
                  | 'missing_trigger_config'
                  | 'unknown_trigger_config'
                  | 'invalid_cron'
                  | 'dangling_entry'
                  | 'duplicate_node_id'
                  | 'invalid_node_type'
                  | 'missing_required_param'
                  | 'unknown_param'
                  | 'invalid_param_type'
                  | 'invalid_enum_value'
                  | 'invalid_output_schema'
                  | 'invalid_edge'
                  | 'dangling_reference'
                  | 'invalid_template'
                  | 'invalid_secret_ref'
                  | 'invalid_usage'
                  | 'invalid_input_schema'
                  | 'workflow_already_exists'
                  | 'workflow_changed'
                  | 'workflow_not_published'
                  | 'idempotency_key_reused'
                  | 'approval_already_decided'
                  | 'run_already_terminal'
                  | 'run_not_finished'
                  | 'bulk_action_active'
                  | 'bulk_count_changed'
                  | 'retention_unavailable'
                  | 'feature_disabled'
                  | 'rate_limited'
                  | 'queue_full'
                  | 'range_too_large'
                  | 'compile_failed'
                  | 'compile_upstream_failed'
                  | 'secrets_unavailable'
                  | 'secret_missing'
                  | 'webhook_signature_missing'
                  | 'webhook_signature_invalid'
                  | 'database_unavailable'
                  | 'database_busy'
                  | 'draining'
                  | 'internal_error';
                details?: {
                  code: string;
                  message: string;
                  path: string;
                }[];
                message: string;
              };
            };
          };
        };
        /** @description Default Response */
        503: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              error: {
                /** @enum {string} */
                code:
                  | 'unauthorized'
                  | 'forbidden'
                  | 'webhook_secret_missing'
                  | 'webhook_secret_invalid'
                  | 'not_found'
                  | 'invalid_request'
                  | 'payload_too_large'
                  | 'unsupported_media_type'
                  | 'invalid_trigger_type'
                  | 'missing_trigger_config'
                  | 'unknown_trigger_config'
                  | 'invalid_cron'
                  | 'dangling_entry'
                  | 'duplicate_node_id'
                  | 'invalid_node_type'
                  | 'missing_required_param'
                  | 'unknown_param'
                  | 'invalid_param_type'
                  | 'invalid_enum_value'
                  | 'invalid_output_schema'
                  | 'invalid_edge'
                  | 'dangling_reference'
                  | 'invalid_template'
                  | 'invalid_secret_ref'
                  | 'invalid_usage'
                  | 'invalid_input_schema'
                  | 'workflow_already_exists'
                  | 'workflow_changed'
                  | 'workflow_not_published'
                  | 'idempotency_key_reused'
                  | 'approval_already_decided'
                  | 'run_already_terminal'
                  | 'run_not_finished'
                  | 'bulk_action_active'
                  | 'bulk_count_changed'
                  | 'retention_unavailable'
                  | 'feature_disabled'
                  | 'rate_limited'
                  | 'queue_full'
                  | 'range_too_large'
                  | 'compile_failed'
                  | 'compile_upstream_failed'
                  | 'secrets_unavailable'
                  | 'secret_missing'
                  | 'webhook_signature_missing'
                  | 'webhook_signature_invalid'
                  | 'database_unavailable'
                  | 'database_busy'
                  | 'draining'
                  | 'internal_error';
                details?: {
                  code: string;
                  message: string;
                  path: string;
                }[];
                message: string;
              };
            };
          };
        };
      };
    };
    delete?: never;
    options?: never;
    head?: never;
    patch?: never;
    trace?: never;
  };
  '/workflows/{workflowId}/schedule/resume': {
    parameters: {
      query?: never;
      header?: never;
      path?: never;
      cookie?: never;
    };
    get?: never;
    put?: never;
    /** @description Fires again from the next occurrence after now; occurrences missed while paused are not caught up. */
    post: {
      parameters: {
        query?: never;
        header?: never;
        path: {
          workflowId: string;
        };
        cookie?: never;
      };
      requestBody: {
        content: {
          'application/json': Record<string, never> | null;
        };
      };
      responses: {
        /** @description Default Response */
        200: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              /** @enum {string} */
              catch_up: 'once' | 'none';
              /** @description Five fields, read in `timezone` */
              cron: string;
              last_fired_at: string | null;
              /** @description Null once the cron has no further occurrence */
              next_fire_at: string | null;
              /** @enum {string} */
              overlap: 'skip' | 'allow';
              paused: boolean;
              /** @description IANA zone; UTC when the trigger names none */
              timezone: string;
              workflow_id: string;
            };
          };
        };
        /** @description Default Response */
        400: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              error: {
                /** @enum {string} */
                code:
                  | 'unauthorized'
                  | 'forbidden'
                  | 'webhook_secret_missing'
                  | 'webhook_secret_invalid'
                  | 'not_found'
                  | 'invalid_request'
                  | 'payload_too_large'
                  | 'unsupported_media_type'
                  | 'invalid_trigger_type'
                  | 'missing_trigger_config'
                  | 'unknown_trigger_config'
                  | 'invalid_cron'
                  | 'dangling_entry'
                  | 'duplicate_node_id'
                  | 'invalid_node_type'
                  | 'missing_required_param'
                  | 'unknown_param'
                  | 'invalid_param_type'
                  | 'invalid_enum_value'
                  | 'invalid_output_schema'
                  | 'invalid_edge'
                  | 'dangling_reference'
                  | 'invalid_template'
                  | 'invalid_secret_ref'
                  | 'invalid_usage'
                  | 'invalid_input_schema'
                  | 'workflow_already_exists'
                  | 'workflow_changed'
                  | 'workflow_not_published'
                  | 'idempotency_key_reused'
                  | 'approval_already_decided'
                  | 'run_already_terminal'
                  | 'run_not_finished'
                  | 'bulk_action_active'
                  | 'bulk_count_changed'
                  | 'retention_unavailable'
                  | 'feature_disabled'
                  | 'rate_limited'
                  | 'queue_full'
                  | 'range_too_large'
                  | 'compile_failed'
                  | 'compile_upstream_failed'
                  | 'secrets_unavailable'
                  | 'secret_missing'
                  | 'webhook_signature_missing'
                  | 'webhook_signature_invalid'
                  | 'database_unavailable'
                  | 'database_busy'
                  | 'draining'
                  | 'internal_error';
                details?: {
                  code: string;
                  message: string;
                  path: string;
                }[];
                message: string;
              };
            };
          };
        };
        /** @description Default Response */
        401: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              error: {
                /** @enum {string} */
                code:
                  | 'unauthorized'
                  | 'forbidden'
                  | 'webhook_secret_missing'
                  | 'webhook_secret_invalid'
                  | 'not_found'
                  | 'invalid_request'
                  | 'payload_too_large'
                  | 'unsupported_media_type'
                  | 'invalid_trigger_type'
                  | 'missing_trigger_config'
                  | 'unknown_trigger_config'
                  | 'invalid_cron'
                  | 'dangling_entry'
                  | 'duplicate_node_id'
                  | 'invalid_node_type'
                  | 'missing_required_param'
                  | 'unknown_param'
                  | 'invalid_param_type'
                  | 'invalid_enum_value'
                  | 'invalid_output_schema'
                  | 'invalid_edge'
                  | 'dangling_reference'
                  | 'invalid_template'
                  | 'invalid_secret_ref'
                  | 'invalid_usage'
                  | 'invalid_input_schema'
                  | 'workflow_already_exists'
                  | 'workflow_changed'
                  | 'workflow_not_published'
                  | 'idempotency_key_reused'
                  | 'approval_already_decided'
                  | 'run_already_terminal'
                  | 'run_not_finished'
                  | 'bulk_action_active'
                  | 'bulk_count_changed'
                  | 'retention_unavailable'
                  | 'feature_disabled'
                  | 'rate_limited'
                  | 'queue_full'
                  | 'range_too_large'
                  | 'compile_failed'
                  | 'compile_upstream_failed'
                  | 'secrets_unavailable'
                  | 'secret_missing'
                  | 'webhook_signature_missing'
                  | 'webhook_signature_invalid'
                  | 'database_unavailable'
                  | 'database_busy'
                  | 'draining'
                  | 'internal_error';
                details?: {
                  code: string;
                  message: string;
                  path: string;
                }[];
                message: string;
              };
            };
          };
        };
        /** @description Default Response */
        403: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              error: {
                /** @enum {string} */
                code:
                  | 'unauthorized'
                  | 'forbidden'
                  | 'webhook_secret_missing'
                  | 'webhook_secret_invalid'
                  | 'not_found'
                  | 'invalid_request'
                  | 'payload_too_large'
                  | 'unsupported_media_type'
                  | 'invalid_trigger_type'
                  | 'missing_trigger_config'
                  | 'unknown_trigger_config'
                  | 'invalid_cron'
                  | 'dangling_entry'
                  | 'duplicate_node_id'
                  | 'invalid_node_type'
                  | 'missing_required_param'
                  | 'unknown_param'
                  | 'invalid_param_type'
                  | 'invalid_enum_value'
                  | 'invalid_output_schema'
                  | 'invalid_edge'
                  | 'dangling_reference'
                  | 'invalid_template'
                  | 'invalid_secret_ref'
                  | 'invalid_usage'
                  | 'invalid_input_schema'
                  | 'workflow_already_exists'
                  | 'workflow_changed'
                  | 'workflow_not_published'
                  | 'idempotency_key_reused'
                  | 'approval_already_decided'
                  | 'run_already_terminal'
                  | 'run_not_finished'
                  | 'bulk_action_active'
                  | 'bulk_count_changed'
                  | 'retention_unavailable'
                  | 'feature_disabled'
                  | 'rate_limited'
                  | 'queue_full'
                  | 'range_too_large'
                  | 'compile_failed'
                  | 'compile_upstream_failed'
                  | 'secrets_unavailable'
                  | 'secret_missing'
                  | 'webhook_signature_missing'
                  | 'webhook_signature_invalid'
                  | 'database_unavailable'
                  | 'database_busy'
                  | 'draining'
                  | 'internal_error';
                details?: {
                  code: string;
                  message: string;
                  path: string;
                }[];
                message: string;
              };
            };
          };
        };
        /** @description Default Response */
        404: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              error: {
                /** @enum {string} */
                code:
                  | 'unauthorized'
                  | 'forbidden'
                  | 'webhook_secret_missing'
                  | 'webhook_secret_invalid'
                  | 'not_found'
                  | 'invalid_request'
                  | 'payload_too_large'
                  | 'unsupported_media_type'
                  | 'invalid_trigger_type'
                  | 'missing_trigger_config'
                  | 'unknown_trigger_config'
                  | 'invalid_cron'
                  | 'dangling_entry'
                  | 'duplicate_node_id'
                  | 'invalid_node_type'
                  | 'missing_required_param'
                  | 'unknown_param'
                  | 'invalid_param_type'
                  | 'invalid_enum_value'
                  | 'invalid_output_schema'
                  | 'invalid_edge'
                  | 'dangling_reference'
                  | 'invalid_template'
                  | 'invalid_secret_ref'
                  | 'invalid_usage'
                  | 'invalid_input_schema'
                  | 'workflow_already_exists'
                  | 'workflow_changed'
                  | 'workflow_not_published'
                  | 'idempotency_key_reused'
                  | 'approval_already_decided'
                  | 'run_already_terminal'
                  | 'run_not_finished'
                  | 'bulk_action_active'
                  | 'bulk_count_changed'
                  | 'retention_unavailable'
                  | 'feature_disabled'
                  | 'rate_limited'
                  | 'queue_full'
                  | 'range_too_large'
                  | 'compile_failed'
                  | 'compile_upstream_failed'
                  | 'secrets_unavailable'
                  | 'secret_missing'
                  | 'webhook_signature_missing'
                  | 'webhook_signature_invalid'
                  | 'database_unavailable'
                  | 'database_busy'
                  | 'draining'
                  | 'internal_error';
                details?: {
                  code: string;
                  message: string;
                  path: string;
                }[];
                message: string;
              };
            };
          };
        };
        /** @description Default Response */
        413: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              error: {
                /** @enum {string} */
                code:
                  | 'unauthorized'
                  | 'forbidden'
                  | 'webhook_secret_missing'
                  | 'webhook_secret_invalid'
                  | 'not_found'
                  | 'invalid_request'
                  | 'payload_too_large'
                  | 'unsupported_media_type'
                  | 'invalid_trigger_type'
                  | 'missing_trigger_config'
                  | 'unknown_trigger_config'
                  | 'invalid_cron'
                  | 'dangling_entry'
                  | 'duplicate_node_id'
                  | 'invalid_node_type'
                  | 'missing_required_param'
                  | 'unknown_param'
                  | 'invalid_param_type'
                  | 'invalid_enum_value'
                  | 'invalid_output_schema'
                  | 'invalid_edge'
                  | 'dangling_reference'
                  | 'invalid_template'
                  | 'invalid_secret_ref'
                  | 'invalid_usage'
                  | 'invalid_input_schema'
                  | 'workflow_already_exists'
                  | 'workflow_changed'
                  | 'workflow_not_published'
                  | 'idempotency_key_reused'
                  | 'approval_already_decided'
                  | 'run_already_terminal'
                  | 'run_not_finished'
                  | 'bulk_action_active'
                  | 'bulk_count_changed'
                  | 'retention_unavailable'
                  | 'feature_disabled'
                  | 'rate_limited'
                  | 'queue_full'
                  | 'range_too_large'
                  | 'compile_failed'
                  | 'compile_upstream_failed'
                  | 'secrets_unavailable'
                  | 'secret_missing'
                  | 'webhook_signature_missing'
                  | 'webhook_signature_invalid'
                  | 'database_unavailable'
                  | 'database_busy'
                  | 'draining'
                  | 'internal_error';
                details?: {
                  code: string;
                  message: string;
                  path: string;
                }[];
                message: string;
              };
            };
          };
        };
        /** @description Default Response */
        415: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              error: {
                /** @enum {string} */
                code:
                  | 'unauthorized'
                  | 'forbidden'
                  | 'webhook_secret_missing'
                  | 'webhook_secret_invalid'
                  | 'not_found'
                  | 'invalid_request'
                  | 'payload_too_large'
                  | 'unsupported_media_type'
                  | 'invalid_trigger_type'
                  | 'missing_trigger_config'
                  | 'unknown_trigger_config'
                  | 'invalid_cron'
                  | 'dangling_entry'
                  | 'duplicate_node_id'
                  | 'invalid_node_type'
                  | 'missing_required_param'
                  | 'unknown_param'
                  | 'invalid_param_type'
                  | 'invalid_enum_value'
                  | 'invalid_output_schema'
                  | 'invalid_edge'
                  | 'dangling_reference'
                  | 'invalid_template'
                  | 'invalid_secret_ref'
                  | 'invalid_usage'
                  | 'invalid_input_schema'
                  | 'workflow_already_exists'
                  | 'workflow_changed'
                  | 'workflow_not_published'
                  | 'idempotency_key_reused'
                  | 'approval_already_decided'
                  | 'run_already_terminal'
                  | 'run_not_finished'
                  | 'bulk_action_active'
                  | 'bulk_count_changed'
                  | 'retention_unavailable'
                  | 'feature_disabled'
                  | 'rate_limited'
                  | 'queue_full'
                  | 'range_too_large'
                  | 'compile_failed'
                  | 'compile_upstream_failed'
                  | 'secrets_unavailable'
                  | 'secret_missing'
                  | 'webhook_signature_missing'
                  | 'webhook_signature_invalid'
                  | 'database_unavailable'
                  | 'database_busy'
                  | 'draining'
                  | 'internal_error';
                details?: {
                  code: string;
                  message: string;
                  path: string;
                }[];
                message: string;
              };
            };
          };
        };
        /** @description Default Response */
        500: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              error: {
                /** @enum {string} */
                code:
                  | 'unauthorized'
                  | 'forbidden'
                  | 'webhook_secret_missing'
                  | 'webhook_secret_invalid'
                  | 'not_found'
                  | 'invalid_request'
                  | 'payload_too_large'
                  | 'unsupported_media_type'
                  | 'invalid_trigger_type'
                  | 'missing_trigger_config'
                  | 'unknown_trigger_config'
                  | 'invalid_cron'
                  | 'dangling_entry'
                  | 'duplicate_node_id'
                  | 'invalid_node_type'
                  | 'missing_required_param'
                  | 'unknown_param'
                  | 'invalid_param_type'
                  | 'invalid_enum_value'
                  | 'invalid_output_schema'
                  | 'invalid_edge'
                  | 'dangling_reference'
                  | 'invalid_template'
                  | 'invalid_secret_ref'
                  | 'invalid_usage'
                  | 'invalid_input_schema'
                  | 'workflow_already_exists'
                  | 'workflow_changed'
                  | 'workflow_not_published'
                  | 'idempotency_key_reused'
                  | 'approval_already_decided'
                  | 'run_already_terminal'
                  | 'run_not_finished'
                  | 'bulk_action_active'
                  | 'bulk_count_changed'
                  | 'retention_unavailable'
                  | 'feature_disabled'
                  | 'rate_limited'
                  | 'queue_full'
                  | 'range_too_large'
                  | 'compile_failed'
                  | 'compile_upstream_failed'
                  | 'secrets_unavailable'
                  | 'secret_missing'
                  | 'webhook_signature_missing'
                  | 'webhook_signature_invalid'
                  | 'database_unavailable'
                  | 'database_busy'
                  | 'draining'
                  | 'internal_error';
                details?: {
                  code: string;
                  message: string;
                  path: string;
                }[];
                message: string;
              };
            };
          };
        };
        /** @description Default Response */
        503: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              error: {
                /** @enum {string} */
                code:
                  | 'unauthorized'
                  | 'forbidden'
                  | 'webhook_secret_missing'
                  | 'webhook_secret_invalid'
                  | 'not_found'
                  | 'invalid_request'
                  | 'payload_too_large'
                  | 'unsupported_media_type'
                  | 'invalid_trigger_type'
                  | 'missing_trigger_config'
                  | 'unknown_trigger_config'
                  | 'invalid_cron'
                  | 'dangling_entry'
                  | 'duplicate_node_id'
                  | 'invalid_node_type'
                  | 'missing_required_param'
                  | 'unknown_param'
                  | 'invalid_param_type'
                  | 'invalid_enum_value'
                  | 'invalid_output_schema'
                  | 'invalid_edge'
                  | 'dangling_reference'
                  | 'invalid_template'
                  | 'invalid_secret_ref'
                  | 'invalid_usage'
                  | 'invalid_input_schema'
                  | 'workflow_already_exists'
                  | 'workflow_changed'
                  | 'workflow_not_published'
                  | 'idempotency_key_reused'
                  | 'approval_already_decided'
                  | 'run_already_terminal'
                  | 'run_not_finished'
                  | 'bulk_action_active'
                  | 'bulk_count_changed'
                  | 'retention_unavailable'
                  | 'feature_disabled'
                  | 'rate_limited'
                  | 'queue_full'
                  | 'range_too_large'
                  | 'compile_failed'
                  | 'compile_upstream_failed'
                  | 'secrets_unavailable'
                  | 'secret_missing'
                  | 'webhook_signature_missing'
                  | 'webhook_signature_invalid'
                  | 'database_unavailable'
                  | 'database_busy'
                  | 'draining'
                  | 'internal_error';
                details?: {
                  code: string;
                  message: string;
                  path: string;
                }[];
                message: string;
              };
            };
          };
        };
      };
    };
    delete?: never;
    options?: never;
    head?: never;
    patch?: never;
    trace?: never;
  };
  '/workflows/{workflowId}/trigger': {
    parameters: {
      query?: never;
      header?: never;
      path?: never;
      cookie?: never;
    };
    get?: never;
    put?: never;
    /** @description Starts a run. Send `Idempotency-Key` to make a retry safe: a replay answers 202 with the first run id and the response header `Idempotent-Replayed: true`. */
    post: {
      parameters: {
        query?: never;
        header?: {
          /** @description 1 to 255 visible ASCII characters (0x21-0x7E); anything else is a 400. The same key and body within 24 hours return the first run with `Idempotent-Replayed: true` and start nothing; the same key with another body is a 422 `idempotency_key_reused`. */
          'idempotency-key'?: string | string[];
        };
        path: {
          workflowId: string;
        };
        cookie?: never;
      };
      requestBody: {
        content: {
          'application/json': {
            input: {
              [key: string]: unknown;
            };
          };
        };
      };
      responses: {
        /** @description Default Response */
        202: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              run_id: string;
              /** @enum {string} */
              status: 'queued';
            };
          };
        };
        /** @description Default Response */
        400: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              error: {
                /** @enum {string} */
                code:
                  | 'unauthorized'
                  | 'forbidden'
                  | 'webhook_secret_missing'
                  | 'webhook_secret_invalid'
                  | 'not_found'
                  | 'invalid_request'
                  | 'payload_too_large'
                  | 'unsupported_media_type'
                  | 'invalid_trigger_type'
                  | 'missing_trigger_config'
                  | 'unknown_trigger_config'
                  | 'invalid_cron'
                  | 'dangling_entry'
                  | 'duplicate_node_id'
                  | 'invalid_node_type'
                  | 'missing_required_param'
                  | 'unknown_param'
                  | 'invalid_param_type'
                  | 'invalid_enum_value'
                  | 'invalid_output_schema'
                  | 'invalid_edge'
                  | 'dangling_reference'
                  | 'invalid_template'
                  | 'invalid_secret_ref'
                  | 'invalid_usage'
                  | 'invalid_input_schema'
                  | 'workflow_already_exists'
                  | 'workflow_changed'
                  | 'workflow_not_published'
                  | 'idempotency_key_reused'
                  | 'approval_already_decided'
                  | 'run_already_terminal'
                  | 'run_not_finished'
                  | 'bulk_action_active'
                  | 'bulk_count_changed'
                  | 'retention_unavailable'
                  | 'feature_disabled'
                  | 'rate_limited'
                  | 'queue_full'
                  | 'range_too_large'
                  | 'compile_failed'
                  | 'compile_upstream_failed'
                  | 'secrets_unavailable'
                  | 'secret_missing'
                  | 'webhook_signature_missing'
                  | 'webhook_signature_invalid'
                  | 'database_unavailable'
                  | 'database_busy'
                  | 'draining'
                  | 'internal_error';
                details?: {
                  code: string;
                  message: string;
                  path: string;
                }[];
                message: string;
              };
            };
          };
        };
        /** @description Default Response */
        401: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              error: {
                /** @enum {string} */
                code:
                  | 'unauthorized'
                  | 'forbidden'
                  | 'webhook_secret_missing'
                  | 'webhook_secret_invalid'
                  | 'not_found'
                  | 'invalid_request'
                  | 'payload_too_large'
                  | 'unsupported_media_type'
                  | 'invalid_trigger_type'
                  | 'missing_trigger_config'
                  | 'unknown_trigger_config'
                  | 'invalid_cron'
                  | 'dangling_entry'
                  | 'duplicate_node_id'
                  | 'invalid_node_type'
                  | 'missing_required_param'
                  | 'unknown_param'
                  | 'invalid_param_type'
                  | 'invalid_enum_value'
                  | 'invalid_output_schema'
                  | 'invalid_edge'
                  | 'dangling_reference'
                  | 'invalid_template'
                  | 'invalid_secret_ref'
                  | 'invalid_usage'
                  | 'invalid_input_schema'
                  | 'workflow_already_exists'
                  | 'workflow_changed'
                  | 'workflow_not_published'
                  | 'idempotency_key_reused'
                  | 'approval_already_decided'
                  | 'run_already_terminal'
                  | 'run_not_finished'
                  | 'bulk_action_active'
                  | 'bulk_count_changed'
                  | 'retention_unavailable'
                  | 'feature_disabled'
                  | 'rate_limited'
                  | 'queue_full'
                  | 'range_too_large'
                  | 'compile_failed'
                  | 'compile_upstream_failed'
                  | 'secrets_unavailable'
                  | 'secret_missing'
                  | 'webhook_signature_missing'
                  | 'webhook_signature_invalid'
                  | 'database_unavailable'
                  | 'database_busy'
                  | 'draining'
                  | 'internal_error';
                details?: {
                  code: string;
                  message: string;
                  path: string;
                }[];
                message: string;
              };
            };
          };
        };
        /** @description Default Response */
        404: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              error: {
                /** @enum {string} */
                code:
                  | 'unauthorized'
                  | 'forbidden'
                  | 'webhook_secret_missing'
                  | 'webhook_secret_invalid'
                  | 'not_found'
                  | 'invalid_request'
                  | 'payload_too_large'
                  | 'unsupported_media_type'
                  | 'invalid_trigger_type'
                  | 'missing_trigger_config'
                  | 'unknown_trigger_config'
                  | 'invalid_cron'
                  | 'dangling_entry'
                  | 'duplicate_node_id'
                  | 'invalid_node_type'
                  | 'missing_required_param'
                  | 'unknown_param'
                  | 'invalid_param_type'
                  | 'invalid_enum_value'
                  | 'invalid_output_schema'
                  | 'invalid_edge'
                  | 'dangling_reference'
                  | 'invalid_template'
                  | 'invalid_secret_ref'
                  | 'invalid_usage'
                  | 'invalid_input_schema'
                  | 'workflow_already_exists'
                  | 'workflow_changed'
                  | 'workflow_not_published'
                  | 'idempotency_key_reused'
                  | 'approval_already_decided'
                  | 'run_already_terminal'
                  | 'run_not_finished'
                  | 'bulk_action_active'
                  | 'bulk_count_changed'
                  | 'retention_unavailable'
                  | 'feature_disabled'
                  | 'rate_limited'
                  | 'queue_full'
                  | 'range_too_large'
                  | 'compile_failed'
                  | 'compile_upstream_failed'
                  | 'secrets_unavailable'
                  | 'secret_missing'
                  | 'webhook_signature_missing'
                  | 'webhook_signature_invalid'
                  | 'database_unavailable'
                  | 'database_busy'
                  | 'draining'
                  | 'internal_error';
                details?: {
                  code: string;
                  message: string;
                  path: string;
                }[];
                message: string;
              };
            };
          };
        };
        /** @description Default Response */
        409: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              error: {
                /** @enum {string} */
                code:
                  | 'unauthorized'
                  | 'forbidden'
                  | 'webhook_secret_missing'
                  | 'webhook_secret_invalid'
                  | 'not_found'
                  | 'invalid_request'
                  | 'payload_too_large'
                  | 'unsupported_media_type'
                  | 'invalid_trigger_type'
                  | 'missing_trigger_config'
                  | 'unknown_trigger_config'
                  | 'invalid_cron'
                  | 'dangling_entry'
                  | 'duplicate_node_id'
                  | 'invalid_node_type'
                  | 'missing_required_param'
                  | 'unknown_param'
                  | 'invalid_param_type'
                  | 'invalid_enum_value'
                  | 'invalid_output_schema'
                  | 'invalid_edge'
                  | 'dangling_reference'
                  | 'invalid_template'
                  | 'invalid_secret_ref'
                  | 'invalid_usage'
                  | 'invalid_input_schema'
                  | 'workflow_already_exists'
                  | 'workflow_changed'
                  | 'workflow_not_published'
                  | 'idempotency_key_reused'
                  | 'approval_already_decided'
                  | 'run_already_terminal'
                  | 'run_not_finished'
                  | 'bulk_action_active'
                  | 'bulk_count_changed'
                  | 'retention_unavailable'
                  | 'feature_disabled'
                  | 'rate_limited'
                  | 'queue_full'
                  | 'range_too_large'
                  | 'compile_failed'
                  | 'compile_upstream_failed'
                  | 'secrets_unavailable'
                  | 'secret_missing'
                  | 'webhook_signature_missing'
                  | 'webhook_signature_invalid'
                  | 'database_unavailable'
                  | 'database_busy'
                  | 'draining'
                  | 'internal_error';
                details?: {
                  code: string;
                  message: string;
                  path: string;
                }[];
                message: string;
              };
            };
          };
        };
        /** @description Default Response */
        413: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              error: {
                /** @enum {string} */
                code:
                  | 'unauthorized'
                  | 'forbidden'
                  | 'webhook_secret_missing'
                  | 'webhook_secret_invalid'
                  | 'not_found'
                  | 'invalid_request'
                  | 'payload_too_large'
                  | 'unsupported_media_type'
                  | 'invalid_trigger_type'
                  | 'missing_trigger_config'
                  | 'unknown_trigger_config'
                  | 'invalid_cron'
                  | 'dangling_entry'
                  | 'duplicate_node_id'
                  | 'invalid_node_type'
                  | 'missing_required_param'
                  | 'unknown_param'
                  | 'invalid_param_type'
                  | 'invalid_enum_value'
                  | 'invalid_output_schema'
                  | 'invalid_edge'
                  | 'dangling_reference'
                  | 'invalid_template'
                  | 'invalid_secret_ref'
                  | 'invalid_usage'
                  | 'invalid_input_schema'
                  | 'workflow_already_exists'
                  | 'workflow_changed'
                  | 'workflow_not_published'
                  | 'idempotency_key_reused'
                  | 'approval_already_decided'
                  | 'run_already_terminal'
                  | 'run_not_finished'
                  | 'bulk_action_active'
                  | 'bulk_count_changed'
                  | 'retention_unavailable'
                  | 'feature_disabled'
                  | 'rate_limited'
                  | 'queue_full'
                  | 'range_too_large'
                  | 'compile_failed'
                  | 'compile_upstream_failed'
                  | 'secrets_unavailable'
                  | 'secret_missing'
                  | 'webhook_signature_missing'
                  | 'webhook_signature_invalid'
                  | 'database_unavailable'
                  | 'database_busy'
                  | 'draining'
                  | 'internal_error';
                details?: {
                  code: string;
                  message: string;
                  path: string;
                }[];
                message: string;
              };
            };
          };
        };
        /** @description Default Response */
        415: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              error: {
                /** @enum {string} */
                code:
                  | 'unauthorized'
                  | 'forbidden'
                  | 'webhook_secret_missing'
                  | 'webhook_secret_invalid'
                  | 'not_found'
                  | 'invalid_request'
                  | 'payload_too_large'
                  | 'unsupported_media_type'
                  | 'invalid_trigger_type'
                  | 'missing_trigger_config'
                  | 'unknown_trigger_config'
                  | 'invalid_cron'
                  | 'dangling_entry'
                  | 'duplicate_node_id'
                  | 'invalid_node_type'
                  | 'missing_required_param'
                  | 'unknown_param'
                  | 'invalid_param_type'
                  | 'invalid_enum_value'
                  | 'invalid_output_schema'
                  | 'invalid_edge'
                  | 'dangling_reference'
                  | 'invalid_template'
                  | 'invalid_secret_ref'
                  | 'invalid_usage'
                  | 'invalid_input_schema'
                  | 'workflow_already_exists'
                  | 'workflow_changed'
                  | 'workflow_not_published'
                  | 'idempotency_key_reused'
                  | 'approval_already_decided'
                  | 'run_already_terminal'
                  | 'run_not_finished'
                  | 'bulk_action_active'
                  | 'bulk_count_changed'
                  | 'retention_unavailable'
                  | 'feature_disabled'
                  | 'rate_limited'
                  | 'queue_full'
                  | 'range_too_large'
                  | 'compile_failed'
                  | 'compile_upstream_failed'
                  | 'secrets_unavailable'
                  | 'secret_missing'
                  | 'webhook_signature_missing'
                  | 'webhook_signature_invalid'
                  | 'database_unavailable'
                  | 'database_busy'
                  | 'draining'
                  | 'internal_error';
                details?: {
                  code: string;
                  message: string;
                  path: string;
                }[];
                message: string;
              };
            };
          };
        };
        /** @description Default Response */
        422: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              error: {
                /** @enum {string} */
                code:
                  | 'unauthorized'
                  | 'forbidden'
                  | 'webhook_secret_missing'
                  | 'webhook_secret_invalid'
                  | 'not_found'
                  | 'invalid_request'
                  | 'payload_too_large'
                  | 'unsupported_media_type'
                  | 'invalid_trigger_type'
                  | 'missing_trigger_config'
                  | 'unknown_trigger_config'
                  | 'invalid_cron'
                  | 'dangling_entry'
                  | 'duplicate_node_id'
                  | 'invalid_node_type'
                  | 'missing_required_param'
                  | 'unknown_param'
                  | 'invalid_param_type'
                  | 'invalid_enum_value'
                  | 'invalid_output_schema'
                  | 'invalid_edge'
                  | 'dangling_reference'
                  | 'invalid_template'
                  | 'invalid_secret_ref'
                  | 'invalid_usage'
                  | 'invalid_input_schema'
                  | 'workflow_already_exists'
                  | 'workflow_changed'
                  | 'workflow_not_published'
                  | 'idempotency_key_reused'
                  | 'approval_already_decided'
                  | 'run_already_terminal'
                  | 'run_not_finished'
                  | 'bulk_action_active'
                  | 'bulk_count_changed'
                  | 'retention_unavailable'
                  | 'feature_disabled'
                  | 'rate_limited'
                  | 'queue_full'
                  | 'range_too_large'
                  | 'compile_failed'
                  | 'compile_upstream_failed'
                  | 'secrets_unavailable'
                  | 'secret_missing'
                  | 'webhook_signature_missing'
                  | 'webhook_signature_invalid'
                  | 'database_unavailable'
                  | 'database_busy'
                  | 'draining'
                  | 'internal_error';
                details?: {
                  code: string;
                  message: string;
                  path: string;
                }[];
                message: string;
              };
            };
          };
        };
        /** @description Default Response */
        503: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              error: {
                /** @enum {string} */
                code:
                  | 'unauthorized'
                  | 'forbidden'
                  | 'webhook_secret_missing'
                  | 'webhook_secret_invalid'
                  | 'not_found'
                  | 'invalid_request'
                  | 'payload_too_large'
                  | 'unsupported_media_type'
                  | 'invalid_trigger_type'
                  | 'missing_trigger_config'
                  | 'unknown_trigger_config'
                  | 'invalid_cron'
                  | 'dangling_entry'
                  | 'duplicate_node_id'
                  | 'invalid_node_type'
                  | 'missing_required_param'
                  | 'unknown_param'
                  | 'invalid_param_type'
                  | 'invalid_enum_value'
                  | 'invalid_output_schema'
                  | 'invalid_edge'
                  | 'dangling_reference'
                  | 'invalid_template'
                  | 'invalid_secret_ref'
                  | 'invalid_usage'
                  | 'invalid_input_schema'
                  | 'workflow_already_exists'
                  | 'workflow_changed'
                  | 'workflow_not_published'
                  | 'idempotency_key_reused'
                  | 'approval_already_decided'
                  | 'run_already_terminal'
                  | 'run_not_finished'
                  | 'bulk_action_active'
                  | 'bulk_count_changed'
                  | 'retention_unavailable'
                  | 'feature_disabled'
                  | 'rate_limited'
                  | 'queue_full'
                  | 'range_too_large'
                  | 'compile_failed'
                  | 'compile_upstream_failed'
                  | 'secrets_unavailable'
                  | 'secret_missing'
                  | 'webhook_signature_missing'
                  | 'webhook_signature_invalid'
                  | 'database_unavailable'
                  | 'database_busy'
                  | 'draining'
                  | 'internal_error';
                details?: {
                  code: string;
                  message: string;
                  path: string;
                }[];
                message: string;
              };
            };
          };
        };
      };
    };
    delete?: never;
    options?: never;
    head?: never;
    patch?: never;
    trace?: never;
  };
  '/workflows/{workflowId}/versions': {
    parameters: {
      query?: never;
      header?: never;
      path?: never;
      cookie?: never;
    };
    /** @description The published versions, newest first, and which one serves. */
    get: {
      parameters: {
        query?: {
          /** @description Versions below this number; the previous page's next_before */
          before?: string;
          /** @description Versions per page, 1 to 200; default 50 */
          limit?: string;
        };
        header?: never;
        path: {
          workflowId: string;
        };
        cookie?: never;
      };
      requestBody?: never;
      responses: {
        /** @description Default Response */
        200: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              draft_changed: boolean;
              next_before: number | null;
              published_version: number | null;
              versions: {
                /** Format: date-time */
                created_at: string;
                serving: boolean;
                version: number;
              }[];
              workflow_id: string;
            };
          };
        };
        /** @description Default Response */
        400: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              error: {
                /** @enum {string} */
                code:
                  | 'unauthorized'
                  | 'forbidden'
                  | 'webhook_secret_missing'
                  | 'webhook_secret_invalid'
                  | 'not_found'
                  | 'invalid_request'
                  | 'payload_too_large'
                  | 'unsupported_media_type'
                  | 'invalid_trigger_type'
                  | 'missing_trigger_config'
                  | 'unknown_trigger_config'
                  | 'invalid_cron'
                  | 'dangling_entry'
                  | 'duplicate_node_id'
                  | 'invalid_node_type'
                  | 'missing_required_param'
                  | 'unknown_param'
                  | 'invalid_param_type'
                  | 'invalid_enum_value'
                  | 'invalid_output_schema'
                  | 'invalid_edge'
                  | 'dangling_reference'
                  | 'invalid_template'
                  | 'invalid_secret_ref'
                  | 'invalid_usage'
                  | 'invalid_input_schema'
                  | 'workflow_already_exists'
                  | 'workflow_changed'
                  | 'workflow_not_published'
                  | 'idempotency_key_reused'
                  | 'approval_already_decided'
                  | 'run_already_terminal'
                  | 'run_not_finished'
                  | 'bulk_action_active'
                  | 'bulk_count_changed'
                  | 'retention_unavailable'
                  | 'feature_disabled'
                  | 'rate_limited'
                  | 'queue_full'
                  | 'range_too_large'
                  | 'compile_failed'
                  | 'compile_upstream_failed'
                  | 'secrets_unavailable'
                  | 'secret_missing'
                  | 'webhook_signature_missing'
                  | 'webhook_signature_invalid'
                  | 'database_unavailable'
                  | 'database_busy'
                  | 'draining'
                  | 'internal_error';
                details?: {
                  code: string;
                  message: string;
                  path: string;
                }[];
                message: string;
              };
            };
          };
        };
        /** @description Default Response */
        401: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              error: {
                /** @enum {string} */
                code:
                  | 'unauthorized'
                  | 'forbidden'
                  | 'webhook_secret_missing'
                  | 'webhook_secret_invalid'
                  | 'not_found'
                  | 'invalid_request'
                  | 'payload_too_large'
                  | 'unsupported_media_type'
                  | 'invalid_trigger_type'
                  | 'missing_trigger_config'
                  | 'unknown_trigger_config'
                  | 'invalid_cron'
                  | 'dangling_entry'
                  | 'duplicate_node_id'
                  | 'invalid_node_type'
                  | 'missing_required_param'
                  | 'unknown_param'
                  | 'invalid_param_type'
                  | 'invalid_enum_value'
                  | 'invalid_output_schema'
                  | 'invalid_edge'
                  | 'dangling_reference'
                  | 'invalid_template'
                  | 'invalid_secret_ref'
                  | 'invalid_usage'
                  | 'invalid_input_schema'
                  | 'workflow_already_exists'
                  | 'workflow_changed'
                  | 'workflow_not_published'
                  | 'idempotency_key_reused'
                  | 'approval_already_decided'
                  | 'run_already_terminal'
                  | 'run_not_finished'
                  | 'bulk_action_active'
                  | 'bulk_count_changed'
                  | 'retention_unavailable'
                  | 'feature_disabled'
                  | 'rate_limited'
                  | 'queue_full'
                  | 'range_too_large'
                  | 'compile_failed'
                  | 'compile_upstream_failed'
                  | 'secrets_unavailable'
                  | 'secret_missing'
                  | 'webhook_signature_missing'
                  | 'webhook_signature_invalid'
                  | 'database_unavailable'
                  | 'database_busy'
                  | 'draining'
                  | 'internal_error';
                details?: {
                  code: string;
                  message: string;
                  path: string;
                }[];
                message: string;
              };
            };
          };
        };
        /** @description Default Response */
        403: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              error: {
                /** @enum {string} */
                code:
                  | 'unauthorized'
                  | 'forbidden'
                  | 'webhook_secret_missing'
                  | 'webhook_secret_invalid'
                  | 'not_found'
                  | 'invalid_request'
                  | 'payload_too_large'
                  | 'unsupported_media_type'
                  | 'invalid_trigger_type'
                  | 'missing_trigger_config'
                  | 'unknown_trigger_config'
                  | 'invalid_cron'
                  | 'dangling_entry'
                  | 'duplicate_node_id'
                  | 'invalid_node_type'
                  | 'missing_required_param'
                  | 'unknown_param'
                  | 'invalid_param_type'
                  | 'invalid_enum_value'
                  | 'invalid_output_schema'
                  | 'invalid_edge'
                  | 'dangling_reference'
                  | 'invalid_template'
                  | 'invalid_secret_ref'
                  | 'invalid_usage'
                  | 'invalid_input_schema'
                  | 'workflow_already_exists'
                  | 'workflow_changed'
                  | 'workflow_not_published'
                  | 'idempotency_key_reused'
                  | 'approval_already_decided'
                  | 'run_already_terminal'
                  | 'run_not_finished'
                  | 'bulk_action_active'
                  | 'bulk_count_changed'
                  | 'retention_unavailable'
                  | 'feature_disabled'
                  | 'rate_limited'
                  | 'queue_full'
                  | 'range_too_large'
                  | 'compile_failed'
                  | 'compile_upstream_failed'
                  | 'secrets_unavailable'
                  | 'secret_missing'
                  | 'webhook_signature_missing'
                  | 'webhook_signature_invalid'
                  | 'database_unavailable'
                  | 'database_busy'
                  | 'draining'
                  | 'internal_error';
                details?: {
                  code: string;
                  message: string;
                  path: string;
                }[];
                message: string;
              };
            };
          };
        };
        /** @description Default Response */
        404: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              error: {
                /** @enum {string} */
                code:
                  | 'unauthorized'
                  | 'forbidden'
                  | 'webhook_secret_missing'
                  | 'webhook_secret_invalid'
                  | 'not_found'
                  | 'invalid_request'
                  | 'payload_too_large'
                  | 'unsupported_media_type'
                  | 'invalid_trigger_type'
                  | 'missing_trigger_config'
                  | 'unknown_trigger_config'
                  | 'invalid_cron'
                  | 'dangling_entry'
                  | 'duplicate_node_id'
                  | 'invalid_node_type'
                  | 'missing_required_param'
                  | 'unknown_param'
                  | 'invalid_param_type'
                  | 'invalid_enum_value'
                  | 'invalid_output_schema'
                  | 'invalid_edge'
                  | 'dangling_reference'
                  | 'invalid_template'
                  | 'invalid_secret_ref'
                  | 'invalid_usage'
                  | 'invalid_input_schema'
                  | 'workflow_already_exists'
                  | 'workflow_changed'
                  | 'workflow_not_published'
                  | 'idempotency_key_reused'
                  | 'approval_already_decided'
                  | 'run_already_terminal'
                  | 'run_not_finished'
                  | 'bulk_action_active'
                  | 'bulk_count_changed'
                  | 'retention_unavailable'
                  | 'feature_disabled'
                  | 'rate_limited'
                  | 'queue_full'
                  | 'range_too_large'
                  | 'compile_failed'
                  | 'compile_upstream_failed'
                  | 'secrets_unavailable'
                  | 'secret_missing'
                  | 'webhook_signature_missing'
                  | 'webhook_signature_invalid'
                  | 'database_unavailable'
                  | 'database_busy'
                  | 'draining'
                  | 'internal_error';
                details?: {
                  code: string;
                  message: string;
                  path: string;
                }[];
                message: string;
              };
            };
          };
        };
        /** @description Default Response */
        500: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              error: {
                /** @enum {string} */
                code:
                  | 'unauthorized'
                  | 'forbidden'
                  | 'webhook_secret_missing'
                  | 'webhook_secret_invalid'
                  | 'not_found'
                  | 'invalid_request'
                  | 'payload_too_large'
                  | 'unsupported_media_type'
                  | 'invalid_trigger_type'
                  | 'missing_trigger_config'
                  | 'unknown_trigger_config'
                  | 'invalid_cron'
                  | 'dangling_entry'
                  | 'duplicate_node_id'
                  | 'invalid_node_type'
                  | 'missing_required_param'
                  | 'unknown_param'
                  | 'invalid_param_type'
                  | 'invalid_enum_value'
                  | 'invalid_output_schema'
                  | 'invalid_edge'
                  | 'dangling_reference'
                  | 'invalid_template'
                  | 'invalid_secret_ref'
                  | 'invalid_usage'
                  | 'invalid_input_schema'
                  | 'workflow_already_exists'
                  | 'workflow_changed'
                  | 'workflow_not_published'
                  | 'idempotency_key_reused'
                  | 'approval_already_decided'
                  | 'run_already_terminal'
                  | 'run_not_finished'
                  | 'bulk_action_active'
                  | 'bulk_count_changed'
                  | 'retention_unavailable'
                  | 'feature_disabled'
                  | 'rate_limited'
                  | 'queue_full'
                  | 'range_too_large'
                  | 'compile_failed'
                  | 'compile_upstream_failed'
                  | 'secrets_unavailable'
                  | 'secret_missing'
                  | 'webhook_signature_missing'
                  | 'webhook_signature_invalid'
                  | 'database_unavailable'
                  | 'database_busy'
                  | 'draining'
                  | 'internal_error';
                details?: {
                  code: string;
                  message: string;
                  path: string;
                }[];
                message: string;
              };
            };
          };
        };
        /** @description Default Response */
        503: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              error: {
                /** @enum {string} */
                code:
                  | 'unauthorized'
                  | 'forbidden'
                  | 'webhook_secret_missing'
                  | 'webhook_secret_invalid'
                  | 'not_found'
                  | 'invalid_request'
                  | 'payload_too_large'
                  | 'unsupported_media_type'
                  | 'invalid_trigger_type'
                  | 'missing_trigger_config'
                  | 'unknown_trigger_config'
                  | 'invalid_cron'
                  | 'dangling_entry'
                  | 'duplicate_node_id'
                  | 'invalid_node_type'
                  | 'missing_required_param'
                  | 'unknown_param'
                  | 'invalid_param_type'
                  | 'invalid_enum_value'
                  | 'invalid_output_schema'
                  | 'invalid_edge'
                  | 'dangling_reference'
                  | 'invalid_template'
                  | 'invalid_secret_ref'
                  | 'invalid_usage'
                  | 'invalid_input_schema'
                  | 'workflow_already_exists'
                  | 'workflow_changed'
                  | 'workflow_not_published'
                  | 'idempotency_key_reused'
                  | 'approval_already_decided'
                  | 'run_already_terminal'
                  | 'run_not_finished'
                  | 'bulk_action_active'
                  | 'bulk_count_changed'
                  | 'retention_unavailable'
                  | 'feature_disabled'
                  | 'rate_limited'
                  | 'queue_full'
                  | 'range_too_large'
                  | 'compile_failed'
                  | 'compile_upstream_failed'
                  | 'secrets_unavailable'
                  | 'secret_missing'
                  | 'webhook_signature_missing'
                  | 'webhook_signature_invalid'
                  | 'database_unavailable'
                  | 'database_busy'
                  | 'draining'
                  | 'internal_error';
                details?: {
                  code: string;
                  message: string;
                  path: string;
                }[];
                message: string;
              };
            };
          };
        };
      };
    };
    put?: never;
    post?: never;
    delete?: never;
    options?: never;
    head?: never;
    patch?: never;
    trace?: never;
  };
  '/workflows/{workflowId}/versions/{version}': {
    parameters: {
      query?: never;
      header?: never;
      path?: never;
      cookie?: never;
    };
    get: {
      parameters: {
        query?: never;
        header?: never;
        path: {
          /** @description A version number, from 1 */
          version: string;
          workflowId: string;
        };
        cookie?: never;
      };
      requestBody?: never;
      responses: {
        /** @description Default Response */
        200: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              /** Format: date-time */
              created_at: string;
              definition: {
                description?: string;
                entry: string;
                id: string;
                limits: {
                  max_ai_tokens?: number;
                  max_steps: number;
                  timeout_seconds?: number;
                };
                name: string;
                nodes: {
                  id: string;
                  next?: string | null;
                  on_false?: string | null;
                  on_true?: string | null;
                  params?: {
                    [key: string]: unknown;
                  };
                  type: string;
                }[];
                trigger: {
                  catch_up?: string;
                  cron?: string;
                  dedupe?: boolean;
                  overlap?: string;
                  priority?: string;
                  /** @enum {string} */
                  secret?: '[Redacted]';
                  signing_secret?: string;
                  timezone?: string;
                  type: string;
                };
                usage?: {
                  /** @description Sample inputs; each must match input_schema */
                  examples?: {
                    input: {
                      [key: string]: unknown;
                    };
                    name: string;
                  }[];
                  /** @description JSON Schema (draft 2020-12) for `trigger.body`, at most 8 KiB: an object root, and only type, properties, required, additionalProperties, items, enum and const of scalars, format (date, time, date-time, duration, email, hostname, ipv4, ipv6, uri, uuid), size and number limits, title, description and $comment; up to 16 levels, 100 properties and 100 enum values per subschema */
                  input_schema?: {
                    [key: string]: unknown;
                  };
                  /** @description What a finished run produces or changes */
                  returns?: string;
                  /** @description One paragraph: the situation this workflow is for, and what it is not for */
                  when_to_use: string;
                };
              };
              serving: boolean;
              version: number;
              workflow_id: string;
            };
          };
        };
        /** @description Default Response */
        400: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              error: {
                /** @enum {string} */
                code:
                  | 'unauthorized'
                  | 'forbidden'
                  | 'webhook_secret_missing'
                  | 'webhook_secret_invalid'
                  | 'not_found'
                  | 'invalid_request'
                  | 'payload_too_large'
                  | 'unsupported_media_type'
                  | 'invalid_trigger_type'
                  | 'missing_trigger_config'
                  | 'unknown_trigger_config'
                  | 'invalid_cron'
                  | 'dangling_entry'
                  | 'duplicate_node_id'
                  | 'invalid_node_type'
                  | 'missing_required_param'
                  | 'unknown_param'
                  | 'invalid_param_type'
                  | 'invalid_enum_value'
                  | 'invalid_output_schema'
                  | 'invalid_edge'
                  | 'dangling_reference'
                  | 'invalid_template'
                  | 'invalid_secret_ref'
                  | 'invalid_usage'
                  | 'invalid_input_schema'
                  | 'workflow_already_exists'
                  | 'workflow_changed'
                  | 'workflow_not_published'
                  | 'idempotency_key_reused'
                  | 'approval_already_decided'
                  | 'run_already_terminal'
                  | 'run_not_finished'
                  | 'bulk_action_active'
                  | 'bulk_count_changed'
                  | 'retention_unavailable'
                  | 'feature_disabled'
                  | 'rate_limited'
                  | 'queue_full'
                  | 'range_too_large'
                  | 'compile_failed'
                  | 'compile_upstream_failed'
                  | 'secrets_unavailable'
                  | 'secret_missing'
                  | 'webhook_signature_missing'
                  | 'webhook_signature_invalid'
                  | 'database_unavailable'
                  | 'database_busy'
                  | 'draining'
                  | 'internal_error';
                details?: {
                  code: string;
                  message: string;
                  path: string;
                }[];
                message: string;
              };
            };
          };
        };
        /** @description Default Response */
        401: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              error: {
                /** @enum {string} */
                code:
                  | 'unauthorized'
                  | 'forbidden'
                  | 'webhook_secret_missing'
                  | 'webhook_secret_invalid'
                  | 'not_found'
                  | 'invalid_request'
                  | 'payload_too_large'
                  | 'unsupported_media_type'
                  | 'invalid_trigger_type'
                  | 'missing_trigger_config'
                  | 'unknown_trigger_config'
                  | 'invalid_cron'
                  | 'dangling_entry'
                  | 'duplicate_node_id'
                  | 'invalid_node_type'
                  | 'missing_required_param'
                  | 'unknown_param'
                  | 'invalid_param_type'
                  | 'invalid_enum_value'
                  | 'invalid_output_schema'
                  | 'invalid_edge'
                  | 'dangling_reference'
                  | 'invalid_template'
                  | 'invalid_secret_ref'
                  | 'invalid_usage'
                  | 'invalid_input_schema'
                  | 'workflow_already_exists'
                  | 'workflow_changed'
                  | 'workflow_not_published'
                  | 'idempotency_key_reused'
                  | 'approval_already_decided'
                  | 'run_already_terminal'
                  | 'run_not_finished'
                  | 'bulk_action_active'
                  | 'bulk_count_changed'
                  | 'retention_unavailable'
                  | 'feature_disabled'
                  | 'rate_limited'
                  | 'queue_full'
                  | 'range_too_large'
                  | 'compile_failed'
                  | 'compile_upstream_failed'
                  | 'secrets_unavailable'
                  | 'secret_missing'
                  | 'webhook_signature_missing'
                  | 'webhook_signature_invalid'
                  | 'database_unavailable'
                  | 'database_busy'
                  | 'draining'
                  | 'internal_error';
                details?: {
                  code: string;
                  message: string;
                  path: string;
                }[];
                message: string;
              };
            };
          };
        };
        /** @description Default Response */
        403: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              error: {
                /** @enum {string} */
                code:
                  | 'unauthorized'
                  | 'forbidden'
                  | 'webhook_secret_missing'
                  | 'webhook_secret_invalid'
                  | 'not_found'
                  | 'invalid_request'
                  | 'payload_too_large'
                  | 'unsupported_media_type'
                  | 'invalid_trigger_type'
                  | 'missing_trigger_config'
                  | 'unknown_trigger_config'
                  | 'invalid_cron'
                  | 'dangling_entry'
                  | 'duplicate_node_id'
                  | 'invalid_node_type'
                  | 'missing_required_param'
                  | 'unknown_param'
                  | 'invalid_param_type'
                  | 'invalid_enum_value'
                  | 'invalid_output_schema'
                  | 'invalid_edge'
                  | 'dangling_reference'
                  | 'invalid_template'
                  | 'invalid_secret_ref'
                  | 'invalid_usage'
                  | 'invalid_input_schema'
                  | 'workflow_already_exists'
                  | 'workflow_changed'
                  | 'workflow_not_published'
                  | 'idempotency_key_reused'
                  | 'approval_already_decided'
                  | 'run_already_terminal'
                  | 'run_not_finished'
                  | 'bulk_action_active'
                  | 'bulk_count_changed'
                  | 'retention_unavailable'
                  | 'feature_disabled'
                  | 'rate_limited'
                  | 'queue_full'
                  | 'range_too_large'
                  | 'compile_failed'
                  | 'compile_upstream_failed'
                  | 'secrets_unavailable'
                  | 'secret_missing'
                  | 'webhook_signature_missing'
                  | 'webhook_signature_invalid'
                  | 'database_unavailable'
                  | 'database_busy'
                  | 'draining'
                  | 'internal_error';
                details?: {
                  code: string;
                  message: string;
                  path: string;
                }[];
                message: string;
              };
            };
          };
        };
        /** @description Default Response */
        404: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              error: {
                /** @enum {string} */
                code:
                  | 'unauthorized'
                  | 'forbidden'
                  | 'webhook_secret_missing'
                  | 'webhook_secret_invalid'
                  | 'not_found'
                  | 'invalid_request'
                  | 'payload_too_large'
                  | 'unsupported_media_type'
                  | 'invalid_trigger_type'
                  | 'missing_trigger_config'
                  | 'unknown_trigger_config'
                  | 'invalid_cron'
                  | 'dangling_entry'
                  | 'duplicate_node_id'
                  | 'invalid_node_type'
                  | 'missing_required_param'
                  | 'unknown_param'
                  | 'invalid_param_type'
                  | 'invalid_enum_value'
                  | 'invalid_output_schema'
                  | 'invalid_edge'
                  | 'dangling_reference'
                  | 'invalid_template'
                  | 'invalid_secret_ref'
                  | 'invalid_usage'
                  | 'invalid_input_schema'
                  | 'workflow_already_exists'
                  | 'workflow_changed'
                  | 'workflow_not_published'
                  | 'idempotency_key_reused'
                  | 'approval_already_decided'
                  | 'run_already_terminal'
                  | 'run_not_finished'
                  | 'bulk_action_active'
                  | 'bulk_count_changed'
                  | 'retention_unavailable'
                  | 'feature_disabled'
                  | 'rate_limited'
                  | 'queue_full'
                  | 'range_too_large'
                  | 'compile_failed'
                  | 'compile_upstream_failed'
                  | 'secrets_unavailable'
                  | 'secret_missing'
                  | 'webhook_signature_missing'
                  | 'webhook_signature_invalid'
                  | 'database_unavailable'
                  | 'database_busy'
                  | 'draining'
                  | 'internal_error';
                details?: {
                  code: string;
                  message: string;
                  path: string;
                }[];
                message: string;
              };
            };
          };
        };
        /** @description Default Response */
        500: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              error: {
                /** @enum {string} */
                code:
                  | 'unauthorized'
                  | 'forbidden'
                  | 'webhook_secret_missing'
                  | 'webhook_secret_invalid'
                  | 'not_found'
                  | 'invalid_request'
                  | 'payload_too_large'
                  | 'unsupported_media_type'
                  | 'invalid_trigger_type'
                  | 'missing_trigger_config'
                  | 'unknown_trigger_config'
                  | 'invalid_cron'
                  | 'dangling_entry'
                  | 'duplicate_node_id'
                  | 'invalid_node_type'
                  | 'missing_required_param'
                  | 'unknown_param'
                  | 'invalid_param_type'
                  | 'invalid_enum_value'
                  | 'invalid_output_schema'
                  | 'invalid_edge'
                  | 'dangling_reference'
                  | 'invalid_template'
                  | 'invalid_secret_ref'
                  | 'invalid_usage'
                  | 'invalid_input_schema'
                  | 'workflow_already_exists'
                  | 'workflow_changed'
                  | 'workflow_not_published'
                  | 'idempotency_key_reused'
                  | 'approval_already_decided'
                  | 'run_already_terminal'
                  | 'run_not_finished'
                  | 'bulk_action_active'
                  | 'bulk_count_changed'
                  | 'retention_unavailable'
                  | 'feature_disabled'
                  | 'rate_limited'
                  | 'queue_full'
                  | 'range_too_large'
                  | 'compile_failed'
                  | 'compile_upstream_failed'
                  | 'secrets_unavailable'
                  | 'secret_missing'
                  | 'webhook_signature_missing'
                  | 'webhook_signature_invalid'
                  | 'database_unavailable'
                  | 'database_busy'
                  | 'draining'
                  | 'internal_error';
                details?: {
                  code: string;
                  message: string;
                  path: string;
                }[];
                message: string;
              };
            };
          };
        };
        /** @description Default Response */
        503: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              error: {
                /** @enum {string} */
                code:
                  | 'unauthorized'
                  | 'forbidden'
                  | 'webhook_secret_missing'
                  | 'webhook_secret_invalid'
                  | 'not_found'
                  | 'invalid_request'
                  | 'payload_too_large'
                  | 'unsupported_media_type'
                  | 'invalid_trigger_type'
                  | 'missing_trigger_config'
                  | 'unknown_trigger_config'
                  | 'invalid_cron'
                  | 'dangling_entry'
                  | 'duplicate_node_id'
                  | 'invalid_node_type'
                  | 'missing_required_param'
                  | 'unknown_param'
                  | 'invalid_param_type'
                  | 'invalid_enum_value'
                  | 'invalid_output_schema'
                  | 'invalid_edge'
                  | 'dangling_reference'
                  | 'invalid_template'
                  | 'invalid_secret_ref'
                  | 'invalid_usage'
                  | 'invalid_input_schema'
                  | 'workflow_already_exists'
                  | 'workflow_changed'
                  | 'workflow_not_published'
                  | 'idempotency_key_reused'
                  | 'approval_already_decided'
                  | 'run_already_terminal'
                  | 'run_not_finished'
                  | 'bulk_action_active'
                  | 'bulk_count_changed'
                  | 'retention_unavailable'
                  | 'feature_disabled'
                  | 'rate_limited'
                  | 'queue_full'
                  | 'range_too_large'
                  | 'compile_failed'
                  | 'compile_upstream_failed'
                  | 'secrets_unavailable'
                  | 'secret_missing'
                  | 'webhook_signature_missing'
                  | 'webhook_signature_invalid'
                  | 'database_unavailable'
                  | 'database_busy'
                  | 'draining'
                  | 'internal_error';
                details?: {
                  code: string;
                  message: string;
                  path: string;
                }[];
                message: string;
              };
            };
          };
        };
      };
    };
    put?: never;
    post?: never;
    delete?: never;
    options?: never;
    head?: never;
    patch?: never;
    trace?: never;
  };
  '/workflows/{workflowId}/versions/{version}/rollback': {
    parameters: {
      query?: never;
      header?: never;
      path?: never;
      cookie?: never;
    };
    get?: never;
    put?: never;
    /** @description Publishes the version's definition again as the next version, through the same checks as publish. A pending draft is replaced. */
    post: {
      parameters: {
        query?: never;
        header?: never;
        path: {
          /** @description A version number, from 1 */
          version: string;
          workflowId: string;
        };
        cookie?: never;
      };
      requestBody: {
        content: {
          'application/json': Record<string, never> | null;
        };
      };
      responses: {
        /** @description Default Response */
        200: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              /** Format: date-time */
              created_at: string;
              definition: {
                description?: string;
                entry: string;
                id: string;
                limits: {
                  max_ai_tokens?: number;
                  max_steps: number;
                  timeout_seconds?: number;
                };
                name: string;
                nodes: {
                  id: string;
                  next?: string | null;
                  on_false?: string | null;
                  on_true?: string | null;
                  params?: {
                    [key: string]: unknown;
                  };
                  type: string;
                }[];
                trigger: {
                  catch_up?: string;
                  cron?: string;
                  dedupe?: boolean;
                  overlap?: string;
                  priority?: string;
                  /** @enum {string} */
                  secret?: '[Redacted]';
                  signing_secret?: string;
                  timezone?: string;
                  type: string;
                };
                usage?: {
                  /** @description Sample inputs; each must match input_schema */
                  examples?: {
                    input: {
                      [key: string]: unknown;
                    };
                    name: string;
                  }[];
                  /** @description JSON Schema (draft 2020-12) for `trigger.body`, at most 8 KiB: an object root, and only type, properties, required, additionalProperties, items, enum and const of scalars, format (date, time, date-time, duration, email, hostname, ipv4, ipv6, uri, uuid), size and number limits, title, description and $comment; up to 16 levels, 100 properties and 100 enum values per subschema */
                  input_schema?: {
                    [key: string]: unknown;
                  };
                  /** @description What a finished run produces or changes */
                  returns?: string;
                  /** @description One paragraph: the situation this workflow is for, and what it is not for */
                  when_to_use: string;
                };
              };
              description: string | null;
              id: string;
              name: string;
              published_at: string | null;
              /** @enum {string} */
              status: 'draft' | 'published';
              trigger_type: string;
              /** Format: date-time */
              updated_at: string;
              warnings?: {
                code: string;
                message: string;
                path: string;
              }[];
            };
          };
        };
        /** @description Default Response */
        400: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              error: {
                /** @enum {string} */
                code:
                  | 'unauthorized'
                  | 'forbidden'
                  | 'webhook_secret_missing'
                  | 'webhook_secret_invalid'
                  | 'not_found'
                  | 'invalid_request'
                  | 'payload_too_large'
                  | 'unsupported_media_type'
                  | 'invalid_trigger_type'
                  | 'missing_trigger_config'
                  | 'unknown_trigger_config'
                  | 'invalid_cron'
                  | 'dangling_entry'
                  | 'duplicate_node_id'
                  | 'invalid_node_type'
                  | 'missing_required_param'
                  | 'unknown_param'
                  | 'invalid_param_type'
                  | 'invalid_enum_value'
                  | 'invalid_output_schema'
                  | 'invalid_edge'
                  | 'dangling_reference'
                  | 'invalid_template'
                  | 'invalid_secret_ref'
                  | 'invalid_usage'
                  | 'invalid_input_schema'
                  | 'workflow_already_exists'
                  | 'workflow_changed'
                  | 'workflow_not_published'
                  | 'idempotency_key_reused'
                  | 'approval_already_decided'
                  | 'run_already_terminal'
                  | 'run_not_finished'
                  | 'bulk_action_active'
                  | 'bulk_count_changed'
                  | 'retention_unavailable'
                  | 'feature_disabled'
                  | 'rate_limited'
                  | 'queue_full'
                  | 'range_too_large'
                  | 'compile_failed'
                  | 'compile_upstream_failed'
                  | 'secrets_unavailable'
                  | 'secret_missing'
                  | 'webhook_signature_missing'
                  | 'webhook_signature_invalid'
                  | 'database_unavailable'
                  | 'database_busy'
                  | 'draining'
                  | 'internal_error';
                details?: {
                  code: string;
                  message: string;
                  path: string;
                }[];
                message: string;
              };
            };
          };
        };
        /** @description Default Response */
        401: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              error: {
                /** @enum {string} */
                code:
                  | 'unauthorized'
                  | 'forbidden'
                  | 'webhook_secret_missing'
                  | 'webhook_secret_invalid'
                  | 'not_found'
                  | 'invalid_request'
                  | 'payload_too_large'
                  | 'unsupported_media_type'
                  | 'invalid_trigger_type'
                  | 'missing_trigger_config'
                  | 'unknown_trigger_config'
                  | 'invalid_cron'
                  | 'dangling_entry'
                  | 'duplicate_node_id'
                  | 'invalid_node_type'
                  | 'missing_required_param'
                  | 'unknown_param'
                  | 'invalid_param_type'
                  | 'invalid_enum_value'
                  | 'invalid_output_schema'
                  | 'invalid_edge'
                  | 'dangling_reference'
                  | 'invalid_template'
                  | 'invalid_secret_ref'
                  | 'invalid_usage'
                  | 'invalid_input_schema'
                  | 'workflow_already_exists'
                  | 'workflow_changed'
                  | 'workflow_not_published'
                  | 'idempotency_key_reused'
                  | 'approval_already_decided'
                  | 'run_already_terminal'
                  | 'run_not_finished'
                  | 'bulk_action_active'
                  | 'bulk_count_changed'
                  | 'retention_unavailable'
                  | 'feature_disabled'
                  | 'rate_limited'
                  | 'queue_full'
                  | 'range_too_large'
                  | 'compile_failed'
                  | 'compile_upstream_failed'
                  | 'secrets_unavailable'
                  | 'secret_missing'
                  | 'webhook_signature_missing'
                  | 'webhook_signature_invalid'
                  | 'database_unavailable'
                  | 'database_busy'
                  | 'draining'
                  | 'internal_error';
                details?: {
                  code: string;
                  message: string;
                  path: string;
                }[];
                message: string;
              };
            };
          };
        };
        /** @description Default Response */
        403: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              error: {
                /** @enum {string} */
                code:
                  | 'unauthorized'
                  | 'forbidden'
                  | 'webhook_secret_missing'
                  | 'webhook_secret_invalid'
                  | 'not_found'
                  | 'invalid_request'
                  | 'payload_too_large'
                  | 'unsupported_media_type'
                  | 'invalid_trigger_type'
                  | 'missing_trigger_config'
                  | 'unknown_trigger_config'
                  | 'invalid_cron'
                  | 'dangling_entry'
                  | 'duplicate_node_id'
                  | 'invalid_node_type'
                  | 'missing_required_param'
                  | 'unknown_param'
                  | 'invalid_param_type'
                  | 'invalid_enum_value'
                  | 'invalid_output_schema'
                  | 'invalid_edge'
                  | 'dangling_reference'
                  | 'invalid_template'
                  | 'invalid_secret_ref'
                  | 'invalid_usage'
                  | 'invalid_input_schema'
                  | 'workflow_already_exists'
                  | 'workflow_changed'
                  | 'workflow_not_published'
                  | 'idempotency_key_reused'
                  | 'approval_already_decided'
                  | 'run_already_terminal'
                  | 'run_not_finished'
                  | 'bulk_action_active'
                  | 'bulk_count_changed'
                  | 'retention_unavailable'
                  | 'feature_disabled'
                  | 'rate_limited'
                  | 'queue_full'
                  | 'range_too_large'
                  | 'compile_failed'
                  | 'compile_upstream_failed'
                  | 'secrets_unavailable'
                  | 'secret_missing'
                  | 'webhook_signature_missing'
                  | 'webhook_signature_invalid'
                  | 'database_unavailable'
                  | 'database_busy'
                  | 'draining'
                  | 'internal_error';
                details?: {
                  code: string;
                  message: string;
                  path: string;
                }[];
                message: string;
              };
            };
          };
        };
        /** @description Default Response */
        404: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              error: {
                /** @enum {string} */
                code:
                  | 'unauthorized'
                  | 'forbidden'
                  | 'webhook_secret_missing'
                  | 'webhook_secret_invalid'
                  | 'not_found'
                  | 'invalid_request'
                  | 'payload_too_large'
                  | 'unsupported_media_type'
                  | 'invalid_trigger_type'
                  | 'missing_trigger_config'
                  | 'unknown_trigger_config'
                  | 'invalid_cron'
                  | 'dangling_entry'
                  | 'duplicate_node_id'
                  | 'invalid_node_type'
                  | 'missing_required_param'
                  | 'unknown_param'
                  | 'invalid_param_type'
                  | 'invalid_enum_value'
                  | 'invalid_output_schema'
                  | 'invalid_edge'
                  | 'dangling_reference'
                  | 'invalid_template'
                  | 'invalid_secret_ref'
                  | 'invalid_usage'
                  | 'invalid_input_schema'
                  | 'workflow_already_exists'
                  | 'workflow_changed'
                  | 'workflow_not_published'
                  | 'idempotency_key_reused'
                  | 'approval_already_decided'
                  | 'run_already_terminal'
                  | 'run_not_finished'
                  | 'bulk_action_active'
                  | 'bulk_count_changed'
                  | 'retention_unavailable'
                  | 'feature_disabled'
                  | 'rate_limited'
                  | 'queue_full'
                  | 'range_too_large'
                  | 'compile_failed'
                  | 'compile_upstream_failed'
                  | 'secrets_unavailable'
                  | 'secret_missing'
                  | 'webhook_signature_missing'
                  | 'webhook_signature_invalid'
                  | 'database_unavailable'
                  | 'database_busy'
                  | 'draining'
                  | 'internal_error';
                details?: {
                  code: string;
                  message: string;
                  path: string;
                }[];
                message: string;
              };
            };
          };
        };
        /** @description Default Response */
        409: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              error: {
                /** @enum {string} */
                code:
                  | 'unauthorized'
                  | 'forbidden'
                  | 'webhook_secret_missing'
                  | 'webhook_secret_invalid'
                  | 'not_found'
                  | 'invalid_request'
                  | 'payload_too_large'
                  | 'unsupported_media_type'
                  | 'invalid_trigger_type'
                  | 'missing_trigger_config'
                  | 'unknown_trigger_config'
                  | 'invalid_cron'
                  | 'dangling_entry'
                  | 'duplicate_node_id'
                  | 'invalid_node_type'
                  | 'missing_required_param'
                  | 'unknown_param'
                  | 'invalid_param_type'
                  | 'invalid_enum_value'
                  | 'invalid_output_schema'
                  | 'invalid_edge'
                  | 'dangling_reference'
                  | 'invalid_template'
                  | 'invalid_secret_ref'
                  | 'invalid_usage'
                  | 'invalid_input_schema'
                  | 'workflow_already_exists'
                  | 'workflow_changed'
                  | 'workflow_not_published'
                  | 'idempotency_key_reused'
                  | 'approval_already_decided'
                  | 'run_already_terminal'
                  | 'run_not_finished'
                  | 'bulk_action_active'
                  | 'bulk_count_changed'
                  | 'retention_unavailable'
                  | 'feature_disabled'
                  | 'rate_limited'
                  | 'queue_full'
                  | 'range_too_large'
                  | 'compile_failed'
                  | 'compile_upstream_failed'
                  | 'secrets_unavailable'
                  | 'secret_missing'
                  | 'webhook_signature_missing'
                  | 'webhook_signature_invalid'
                  | 'database_unavailable'
                  | 'database_busy'
                  | 'draining'
                  | 'internal_error';
                details?: {
                  code: string;
                  message: string;
                  path: string;
                }[];
                message: string;
              };
            };
          };
        };
        /** @description Default Response */
        413: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              error: {
                /** @enum {string} */
                code:
                  | 'unauthorized'
                  | 'forbidden'
                  | 'webhook_secret_missing'
                  | 'webhook_secret_invalid'
                  | 'not_found'
                  | 'invalid_request'
                  | 'payload_too_large'
                  | 'unsupported_media_type'
                  | 'invalid_trigger_type'
                  | 'missing_trigger_config'
                  | 'unknown_trigger_config'
                  | 'invalid_cron'
                  | 'dangling_entry'
                  | 'duplicate_node_id'
                  | 'invalid_node_type'
                  | 'missing_required_param'
                  | 'unknown_param'
                  | 'invalid_param_type'
                  | 'invalid_enum_value'
                  | 'invalid_output_schema'
                  | 'invalid_edge'
                  | 'dangling_reference'
                  | 'invalid_template'
                  | 'invalid_secret_ref'
                  | 'invalid_usage'
                  | 'invalid_input_schema'
                  | 'workflow_already_exists'
                  | 'workflow_changed'
                  | 'workflow_not_published'
                  | 'idempotency_key_reused'
                  | 'approval_already_decided'
                  | 'run_already_terminal'
                  | 'run_not_finished'
                  | 'bulk_action_active'
                  | 'bulk_count_changed'
                  | 'retention_unavailable'
                  | 'feature_disabled'
                  | 'rate_limited'
                  | 'queue_full'
                  | 'range_too_large'
                  | 'compile_failed'
                  | 'compile_upstream_failed'
                  | 'secrets_unavailable'
                  | 'secret_missing'
                  | 'webhook_signature_missing'
                  | 'webhook_signature_invalid'
                  | 'database_unavailable'
                  | 'database_busy'
                  | 'draining'
                  | 'internal_error';
                details?: {
                  code: string;
                  message: string;
                  path: string;
                }[];
                message: string;
              };
            };
          };
        };
        /** @description Default Response */
        415: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              error: {
                /** @enum {string} */
                code:
                  | 'unauthorized'
                  | 'forbidden'
                  | 'webhook_secret_missing'
                  | 'webhook_secret_invalid'
                  | 'not_found'
                  | 'invalid_request'
                  | 'payload_too_large'
                  | 'unsupported_media_type'
                  | 'invalid_trigger_type'
                  | 'missing_trigger_config'
                  | 'unknown_trigger_config'
                  | 'invalid_cron'
                  | 'dangling_entry'
                  | 'duplicate_node_id'
                  | 'invalid_node_type'
                  | 'missing_required_param'
                  | 'unknown_param'
                  | 'invalid_param_type'
                  | 'invalid_enum_value'
                  | 'invalid_output_schema'
                  | 'invalid_edge'
                  | 'dangling_reference'
                  | 'invalid_template'
                  | 'invalid_secret_ref'
                  | 'invalid_usage'
                  | 'invalid_input_schema'
                  | 'workflow_already_exists'
                  | 'workflow_changed'
                  | 'workflow_not_published'
                  | 'idempotency_key_reused'
                  | 'approval_already_decided'
                  | 'run_already_terminal'
                  | 'run_not_finished'
                  | 'bulk_action_active'
                  | 'bulk_count_changed'
                  | 'retention_unavailable'
                  | 'feature_disabled'
                  | 'rate_limited'
                  | 'queue_full'
                  | 'range_too_large'
                  | 'compile_failed'
                  | 'compile_upstream_failed'
                  | 'secrets_unavailable'
                  | 'secret_missing'
                  | 'webhook_signature_missing'
                  | 'webhook_signature_invalid'
                  | 'database_unavailable'
                  | 'database_busy'
                  | 'draining'
                  | 'internal_error';
                details?: {
                  code: string;
                  message: string;
                  path: string;
                }[];
                message: string;
              };
            };
          };
        };
        /** @description Default Response */
        422: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              error: {
                /** @enum {string} */
                code:
                  | 'unauthorized'
                  | 'forbidden'
                  | 'webhook_secret_missing'
                  | 'webhook_secret_invalid'
                  | 'not_found'
                  | 'invalid_request'
                  | 'payload_too_large'
                  | 'unsupported_media_type'
                  | 'invalid_trigger_type'
                  | 'missing_trigger_config'
                  | 'unknown_trigger_config'
                  | 'invalid_cron'
                  | 'dangling_entry'
                  | 'duplicate_node_id'
                  | 'invalid_node_type'
                  | 'missing_required_param'
                  | 'unknown_param'
                  | 'invalid_param_type'
                  | 'invalid_enum_value'
                  | 'invalid_output_schema'
                  | 'invalid_edge'
                  | 'dangling_reference'
                  | 'invalid_template'
                  | 'invalid_secret_ref'
                  | 'invalid_usage'
                  | 'invalid_input_schema'
                  | 'workflow_already_exists'
                  | 'workflow_changed'
                  | 'workflow_not_published'
                  | 'idempotency_key_reused'
                  | 'approval_already_decided'
                  | 'run_already_terminal'
                  | 'run_not_finished'
                  | 'bulk_action_active'
                  | 'bulk_count_changed'
                  | 'retention_unavailable'
                  | 'feature_disabled'
                  | 'rate_limited'
                  | 'queue_full'
                  | 'range_too_large'
                  | 'compile_failed'
                  | 'compile_upstream_failed'
                  | 'secrets_unavailable'
                  | 'secret_missing'
                  | 'webhook_signature_missing'
                  | 'webhook_signature_invalid'
                  | 'database_unavailable'
                  | 'database_busy'
                  | 'draining'
                  | 'internal_error';
                details?: {
                  code: string;
                  message: string;
                  path: string;
                }[];
                message: string;
              };
            };
          };
        };
        /** @description Default Response */
        500: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              error: {
                /** @enum {string} */
                code:
                  | 'unauthorized'
                  | 'forbidden'
                  | 'webhook_secret_missing'
                  | 'webhook_secret_invalid'
                  | 'not_found'
                  | 'invalid_request'
                  | 'payload_too_large'
                  | 'unsupported_media_type'
                  | 'invalid_trigger_type'
                  | 'missing_trigger_config'
                  | 'unknown_trigger_config'
                  | 'invalid_cron'
                  | 'dangling_entry'
                  | 'duplicate_node_id'
                  | 'invalid_node_type'
                  | 'missing_required_param'
                  | 'unknown_param'
                  | 'invalid_param_type'
                  | 'invalid_enum_value'
                  | 'invalid_output_schema'
                  | 'invalid_edge'
                  | 'dangling_reference'
                  | 'invalid_template'
                  | 'invalid_secret_ref'
                  | 'invalid_usage'
                  | 'invalid_input_schema'
                  | 'workflow_already_exists'
                  | 'workflow_changed'
                  | 'workflow_not_published'
                  | 'idempotency_key_reused'
                  | 'approval_already_decided'
                  | 'run_already_terminal'
                  | 'run_not_finished'
                  | 'bulk_action_active'
                  | 'bulk_count_changed'
                  | 'retention_unavailable'
                  | 'feature_disabled'
                  | 'rate_limited'
                  | 'queue_full'
                  | 'range_too_large'
                  | 'compile_failed'
                  | 'compile_upstream_failed'
                  | 'secrets_unavailable'
                  | 'secret_missing'
                  | 'webhook_signature_missing'
                  | 'webhook_signature_invalid'
                  | 'database_unavailable'
                  | 'database_busy'
                  | 'draining'
                  | 'internal_error';
                details?: {
                  code: string;
                  message: string;
                  path: string;
                }[];
                message: string;
              };
            };
          };
        };
        /** @description Default Response */
        503: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              error: {
                /** @enum {string} */
                code:
                  | 'unauthorized'
                  | 'forbidden'
                  | 'webhook_secret_missing'
                  | 'webhook_secret_invalid'
                  | 'not_found'
                  | 'invalid_request'
                  | 'payload_too_large'
                  | 'unsupported_media_type'
                  | 'invalid_trigger_type'
                  | 'missing_trigger_config'
                  | 'unknown_trigger_config'
                  | 'invalid_cron'
                  | 'dangling_entry'
                  | 'duplicate_node_id'
                  | 'invalid_node_type'
                  | 'missing_required_param'
                  | 'unknown_param'
                  | 'invalid_param_type'
                  | 'invalid_enum_value'
                  | 'invalid_output_schema'
                  | 'invalid_edge'
                  | 'dangling_reference'
                  | 'invalid_template'
                  | 'invalid_secret_ref'
                  | 'invalid_usage'
                  | 'invalid_input_schema'
                  | 'workflow_already_exists'
                  | 'workflow_changed'
                  | 'workflow_not_published'
                  | 'idempotency_key_reused'
                  | 'approval_already_decided'
                  | 'run_already_terminal'
                  | 'run_not_finished'
                  | 'bulk_action_active'
                  | 'bulk_count_changed'
                  | 'retention_unavailable'
                  | 'feature_disabled'
                  | 'rate_limited'
                  | 'queue_full'
                  | 'range_too_large'
                  | 'compile_failed'
                  | 'compile_upstream_failed'
                  | 'secrets_unavailable'
                  | 'secret_missing'
                  | 'webhook_signature_missing'
                  | 'webhook_signature_invalid'
                  | 'database_unavailable'
                  | 'database_busy'
                  | 'draining'
                  | 'internal_error';
                details?: {
                  code: string;
                  message: string;
                  path: string;
                }[];
                message: string;
              };
            };
          };
        };
      };
    };
    delete?: never;
    options?: never;
    head?: never;
    patch?: never;
    trace?: never;
  };
  '/workflows/compile': {
    parameters: {
      query?: never;
      header?: never;
      path?: never;
      cookie?: never;
    };
    get?: never;
    put?: never;
    /** @description Turns a plain-English description into a draft that uses catalog node types only, or a refusal. Off unless NL_COMPILER_ENABLED=true (404 feature_disabled). A draft still has to be published. */
    post: {
      parameters: {
        query?: never;
        header?: never;
        path?: never;
        cookie?: never;
      };
      requestBody: {
        content: {
          'application/json': {
            description: string;
          };
        };
      };
      responses: {
        /** @description Default Response */
        200: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              refusal: {
                missing_capabilities: string[];
                reason: string;
              };
            };
          };
        };
        /** @description Default Response */
        201: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              draft: {
                /** Format: date-time */
                created_at: string;
                definition: {
                  description?: string;
                  entry: string;
                  id: string;
                  limits: {
                    max_ai_tokens?: number;
                    max_steps: number;
                    timeout_seconds?: number;
                  };
                  name: string;
                  nodes: {
                    id: string;
                    next?: string | null;
                    on_false?: string | null;
                    on_true?: string | null;
                    params?: {
                      [key: string]: unknown;
                    };
                    type: string;
                  }[];
                  trigger: {
                    catch_up?: string;
                    cron?: string;
                    dedupe?: boolean;
                    overlap?: string;
                    priority?: string;
                    /** @enum {string} */
                    secret?: '[Redacted]';
                    signing_secret?: string;
                    timezone?: string;
                    type: string;
                  };
                  usage?: {
                    /** @description Sample inputs; each must match input_schema */
                    examples?: {
                      input: {
                        [key: string]: unknown;
                      };
                      name: string;
                    }[];
                    /** @description JSON Schema (draft 2020-12) for `trigger.body`, at most 8 KiB: an object root, and only type, properties, required, additionalProperties, items, enum and const of scalars, format (date, time, date-time, duration, email, hostname, ipv4, ipv6, uri, uuid), size and number limits, title, description and $comment; up to 16 levels, 100 properties and 100 enum values per subschema */
                    input_schema?: {
                      [key: string]: unknown;
                    };
                    /** @description What a finished run produces or changes */
                    returns?: string;
                    /** @description One paragraph: the situation this workflow is for, and what it is not for */
                    when_to_use: string;
                  };
                };
                description: string | null;
                id: string;
                name: string;
                published_at: string | null;
                /** @enum {string} */
                status: 'draft' | 'published';
                trigger_type: string;
                /** Format: date-time */
                updated_at: string;
                warnings?: {
                  code: string;
                  message: string;
                  path: string;
                }[];
              };
              explanation: string;
              warnings: string[];
            };
          };
        };
        /** @description Default Response */
        400: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              error: {
                /** @enum {string} */
                code:
                  | 'unauthorized'
                  | 'forbidden'
                  | 'webhook_secret_missing'
                  | 'webhook_secret_invalid'
                  | 'not_found'
                  | 'invalid_request'
                  | 'payload_too_large'
                  | 'unsupported_media_type'
                  | 'invalid_trigger_type'
                  | 'missing_trigger_config'
                  | 'unknown_trigger_config'
                  | 'invalid_cron'
                  | 'dangling_entry'
                  | 'duplicate_node_id'
                  | 'invalid_node_type'
                  | 'missing_required_param'
                  | 'unknown_param'
                  | 'invalid_param_type'
                  | 'invalid_enum_value'
                  | 'invalid_output_schema'
                  | 'invalid_edge'
                  | 'dangling_reference'
                  | 'invalid_template'
                  | 'invalid_secret_ref'
                  | 'invalid_usage'
                  | 'invalid_input_schema'
                  | 'workflow_already_exists'
                  | 'workflow_changed'
                  | 'workflow_not_published'
                  | 'idempotency_key_reused'
                  | 'approval_already_decided'
                  | 'run_already_terminal'
                  | 'run_not_finished'
                  | 'bulk_action_active'
                  | 'bulk_count_changed'
                  | 'retention_unavailable'
                  | 'feature_disabled'
                  | 'rate_limited'
                  | 'queue_full'
                  | 'range_too_large'
                  | 'compile_failed'
                  | 'compile_upstream_failed'
                  | 'secrets_unavailable'
                  | 'secret_missing'
                  | 'webhook_signature_missing'
                  | 'webhook_signature_invalid'
                  | 'database_unavailable'
                  | 'database_busy'
                  | 'draining'
                  | 'internal_error';
                details?: {
                  code: string;
                  message: string;
                  path: string;
                }[];
                message: string;
              };
            };
          };
        };
        /** @description Default Response */
        401: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              error: {
                /** @enum {string} */
                code:
                  | 'unauthorized'
                  | 'forbidden'
                  | 'webhook_secret_missing'
                  | 'webhook_secret_invalid'
                  | 'not_found'
                  | 'invalid_request'
                  | 'payload_too_large'
                  | 'unsupported_media_type'
                  | 'invalid_trigger_type'
                  | 'missing_trigger_config'
                  | 'unknown_trigger_config'
                  | 'invalid_cron'
                  | 'dangling_entry'
                  | 'duplicate_node_id'
                  | 'invalid_node_type'
                  | 'missing_required_param'
                  | 'unknown_param'
                  | 'invalid_param_type'
                  | 'invalid_enum_value'
                  | 'invalid_output_schema'
                  | 'invalid_edge'
                  | 'dangling_reference'
                  | 'invalid_template'
                  | 'invalid_secret_ref'
                  | 'invalid_usage'
                  | 'invalid_input_schema'
                  | 'workflow_already_exists'
                  | 'workflow_changed'
                  | 'workflow_not_published'
                  | 'idempotency_key_reused'
                  | 'approval_already_decided'
                  | 'run_already_terminal'
                  | 'run_not_finished'
                  | 'bulk_action_active'
                  | 'bulk_count_changed'
                  | 'retention_unavailable'
                  | 'feature_disabled'
                  | 'rate_limited'
                  | 'queue_full'
                  | 'range_too_large'
                  | 'compile_failed'
                  | 'compile_upstream_failed'
                  | 'secrets_unavailable'
                  | 'secret_missing'
                  | 'webhook_signature_missing'
                  | 'webhook_signature_invalid'
                  | 'database_unavailable'
                  | 'database_busy'
                  | 'draining'
                  | 'internal_error';
                details?: {
                  code: string;
                  message: string;
                  path: string;
                }[];
                message: string;
              };
            };
          };
        };
        /** @description Default Response */
        404: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              error: {
                /** @enum {string} */
                code:
                  | 'unauthorized'
                  | 'forbidden'
                  | 'webhook_secret_missing'
                  | 'webhook_secret_invalid'
                  | 'not_found'
                  | 'invalid_request'
                  | 'payload_too_large'
                  | 'unsupported_media_type'
                  | 'invalid_trigger_type'
                  | 'missing_trigger_config'
                  | 'unknown_trigger_config'
                  | 'invalid_cron'
                  | 'dangling_entry'
                  | 'duplicate_node_id'
                  | 'invalid_node_type'
                  | 'missing_required_param'
                  | 'unknown_param'
                  | 'invalid_param_type'
                  | 'invalid_enum_value'
                  | 'invalid_output_schema'
                  | 'invalid_edge'
                  | 'dangling_reference'
                  | 'invalid_template'
                  | 'invalid_secret_ref'
                  | 'invalid_usage'
                  | 'invalid_input_schema'
                  | 'workflow_already_exists'
                  | 'workflow_changed'
                  | 'workflow_not_published'
                  | 'idempotency_key_reused'
                  | 'approval_already_decided'
                  | 'run_already_terminal'
                  | 'run_not_finished'
                  | 'bulk_action_active'
                  | 'bulk_count_changed'
                  | 'retention_unavailable'
                  | 'feature_disabled'
                  | 'rate_limited'
                  | 'queue_full'
                  | 'range_too_large'
                  | 'compile_failed'
                  | 'compile_upstream_failed'
                  | 'secrets_unavailable'
                  | 'secret_missing'
                  | 'webhook_signature_missing'
                  | 'webhook_signature_invalid'
                  | 'database_unavailable'
                  | 'database_busy'
                  | 'draining'
                  | 'internal_error';
                details?: {
                  code: string;
                  message: string;
                  path: string;
                }[];
                message: string;
              };
            };
          };
        };
        /** @description Default Response */
        409: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              error: {
                /** @enum {string} */
                code:
                  | 'unauthorized'
                  | 'forbidden'
                  | 'webhook_secret_missing'
                  | 'webhook_secret_invalid'
                  | 'not_found'
                  | 'invalid_request'
                  | 'payload_too_large'
                  | 'unsupported_media_type'
                  | 'invalid_trigger_type'
                  | 'missing_trigger_config'
                  | 'unknown_trigger_config'
                  | 'invalid_cron'
                  | 'dangling_entry'
                  | 'duplicate_node_id'
                  | 'invalid_node_type'
                  | 'missing_required_param'
                  | 'unknown_param'
                  | 'invalid_param_type'
                  | 'invalid_enum_value'
                  | 'invalid_output_schema'
                  | 'invalid_edge'
                  | 'dangling_reference'
                  | 'invalid_template'
                  | 'invalid_secret_ref'
                  | 'invalid_usage'
                  | 'invalid_input_schema'
                  | 'workflow_already_exists'
                  | 'workflow_changed'
                  | 'workflow_not_published'
                  | 'idempotency_key_reused'
                  | 'approval_already_decided'
                  | 'run_already_terminal'
                  | 'run_not_finished'
                  | 'bulk_action_active'
                  | 'bulk_count_changed'
                  | 'retention_unavailable'
                  | 'feature_disabled'
                  | 'rate_limited'
                  | 'queue_full'
                  | 'range_too_large'
                  | 'compile_failed'
                  | 'compile_upstream_failed'
                  | 'secrets_unavailable'
                  | 'secret_missing'
                  | 'webhook_signature_missing'
                  | 'webhook_signature_invalid'
                  | 'database_unavailable'
                  | 'database_busy'
                  | 'draining'
                  | 'internal_error';
                details?: {
                  code: string;
                  message: string;
                  path: string;
                }[];
                message: string;
              };
            };
          };
        };
        /** @description Default Response */
        413: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              error: {
                /** @enum {string} */
                code:
                  | 'unauthorized'
                  | 'forbidden'
                  | 'webhook_secret_missing'
                  | 'webhook_secret_invalid'
                  | 'not_found'
                  | 'invalid_request'
                  | 'payload_too_large'
                  | 'unsupported_media_type'
                  | 'invalid_trigger_type'
                  | 'missing_trigger_config'
                  | 'unknown_trigger_config'
                  | 'invalid_cron'
                  | 'dangling_entry'
                  | 'duplicate_node_id'
                  | 'invalid_node_type'
                  | 'missing_required_param'
                  | 'unknown_param'
                  | 'invalid_param_type'
                  | 'invalid_enum_value'
                  | 'invalid_output_schema'
                  | 'invalid_edge'
                  | 'dangling_reference'
                  | 'invalid_template'
                  | 'invalid_secret_ref'
                  | 'invalid_usage'
                  | 'invalid_input_schema'
                  | 'workflow_already_exists'
                  | 'workflow_changed'
                  | 'workflow_not_published'
                  | 'idempotency_key_reused'
                  | 'approval_already_decided'
                  | 'run_already_terminal'
                  | 'run_not_finished'
                  | 'bulk_action_active'
                  | 'bulk_count_changed'
                  | 'retention_unavailable'
                  | 'feature_disabled'
                  | 'rate_limited'
                  | 'queue_full'
                  | 'range_too_large'
                  | 'compile_failed'
                  | 'compile_upstream_failed'
                  | 'secrets_unavailable'
                  | 'secret_missing'
                  | 'webhook_signature_missing'
                  | 'webhook_signature_invalid'
                  | 'database_unavailable'
                  | 'database_busy'
                  | 'draining'
                  | 'internal_error';
                details?: {
                  code: string;
                  message: string;
                  path: string;
                }[];
                message: string;
              };
            };
          };
        };
        /** @description Default Response */
        415: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              error: {
                /** @enum {string} */
                code:
                  | 'unauthorized'
                  | 'forbidden'
                  | 'webhook_secret_missing'
                  | 'webhook_secret_invalid'
                  | 'not_found'
                  | 'invalid_request'
                  | 'payload_too_large'
                  | 'unsupported_media_type'
                  | 'invalid_trigger_type'
                  | 'missing_trigger_config'
                  | 'unknown_trigger_config'
                  | 'invalid_cron'
                  | 'dangling_entry'
                  | 'duplicate_node_id'
                  | 'invalid_node_type'
                  | 'missing_required_param'
                  | 'unknown_param'
                  | 'invalid_param_type'
                  | 'invalid_enum_value'
                  | 'invalid_output_schema'
                  | 'invalid_edge'
                  | 'dangling_reference'
                  | 'invalid_template'
                  | 'invalid_secret_ref'
                  | 'invalid_usage'
                  | 'invalid_input_schema'
                  | 'workflow_already_exists'
                  | 'workflow_changed'
                  | 'workflow_not_published'
                  | 'idempotency_key_reused'
                  | 'approval_already_decided'
                  | 'run_already_terminal'
                  | 'run_not_finished'
                  | 'bulk_action_active'
                  | 'bulk_count_changed'
                  | 'retention_unavailable'
                  | 'feature_disabled'
                  | 'rate_limited'
                  | 'queue_full'
                  | 'range_too_large'
                  | 'compile_failed'
                  | 'compile_upstream_failed'
                  | 'secrets_unavailable'
                  | 'secret_missing'
                  | 'webhook_signature_missing'
                  | 'webhook_signature_invalid'
                  | 'database_unavailable'
                  | 'database_busy'
                  | 'draining'
                  | 'internal_error';
                details?: {
                  code: string;
                  message: string;
                  path: string;
                }[];
                message: string;
              };
            };
          };
        };
        /** @description Default Response */
        422: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              error: {
                /** @enum {string} */
                code:
                  | 'unauthorized'
                  | 'forbidden'
                  | 'webhook_secret_missing'
                  | 'webhook_secret_invalid'
                  | 'not_found'
                  | 'invalid_request'
                  | 'payload_too_large'
                  | 'unsupported_media_type'
                  | 'invalid_trigger_type'
                  | 'missing_trigger_config'
                  | 'unknown_trigger_config'
                  | 'invalid_cron'
                  | 'dangling_entry'
                  | 'duplicate_node_id'
                  | 'invalid_node_type'
                  | 'missing_required_param'
                  | 'unknown_param'
                  | 'invalid_param_type'
                  | 'invalid_enum_value'
                  | 'invalid_output_schema'
                  | 'invalid_edge'
                  | 'dangling_reference'
                  | 'invalid_template'
                  | 'invalid_secret_ref'
                  | 'invalid_usage'
                  | 'invalid_input_schema'
                  | 'workflow_already_exists'
                  | 'workflow_changed'
                  | 'workflow_not_published'
                  | 'idempotency_key_reused'
                  | 'approval_already_decided'
                  | 'run_already_terminal'
                  | 'run_not_finished'
                  | 'bulk_action_active'
                  | 'bulk_count_changed'
                  | 'retention_unavailable'
                  | 'feature_disabled'
                  | 'rate_limited'
                  | 'queue_full'
                  | 'range_too_large'
                  | 'compile_failed'
                  | 'compile_upstream_failed'
                  | 'secrets_unavailable'
                  | 'secret_missing'
                  | 'webhook_signature_missing'
                  | 'webhook_signature_invalid'
                  | 'database_unavailable'
                  | 'database_busy'
                  | 'draining'
                  | 'internal_error';
                details?: {
                  code: string;
                  message: string;
                  path: string;
                }[];
                message: string;
              };
            };
          };
        };
        /** @description Default Response */
        500: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              error: {
                /** @enum {string} */
                code:
                  | 'unauthorized'
                  | 'forbidden'
                  | 'webhook_secret_missing'
                  | 'webhook_secret_invalid'
                  | 'not_found'
                  | 'invalid_request'
                  | 'payload_too_large'
                  | 'unsupported_media_type'
                  | 'invalid_trigger_type'
                  | 'missing_trigger_config'
                  | 'unknown_trigger_config'
                  | 'invalid_cron'
                  | 'dangling_entry'
                  | 'duplicate_node_id'
                  | 'invalid_node_type'
                  | 'missing_required_param'
                  | 'unknown_param'
                  | 'invalid_param_type'
                  | 'invalid_enum_value'
                  | 'invalid_output_schema'
                  | 'invalid_edge'
                  | 'dangling_reference'
                  | 'invalid_template'
                  | 'invalid_secret_ref'
                  | 'invalid_usage'
                  | 'invalid_input_schema'
                  | 'workflow_already_exists'
                  | 'workflow_changed'
                  | 'workflow_not_published'
                  | 'idempotency_key_reused'
                  | 'approval_already_decided'
                  | 'run_already_terminal'
                  | 'run_not_finished'
                  | 'bulk_action_active'
                  | 'bulk_count_changed'
                  | 'retention_unavailable'
                  | 'feature_disabled'
                  | 'rate_limited'
                  | 'queue_full'
                  | 'range_too_large'
                  | 'compile_failed'
                  | 'compile_upstream_failed'
                  | 'secrets_unavailable'
                  | 'secret_missing'
                  | 'webhook_signature_missing'
                  | 'webhook_signature_invalid'
                  | 'database_unavailable'
                  | 'database_busy'
                  | 'draining'
                  | 'internal_error';
                details?: {
                  code: string;
                  message: string;
                  path: string;
                }[];
                message: string;
              };
            };
          };
        };
        /** @description Default Response */
        502: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              error: {
                /** @enum {string} */
                code:
                  | 'unauthorized'
                  | 'forbidden'
                  | 'webhook_secret_missing'
                  | 'webhook_secret_invalid'
                  | 'not_found'
                  | 'invalid_request'
                  | 'payload_too_large'
                  | 'unsupported_media_type'
                  | 'invalid_trigger_type'
                  | 'missing_trigger_config'
                  | 'unknown_trigger_config'
                  | 'invalid_cron'
                  | 'dangling_entry'
                  | 'duplicate_node_id'
                  | 'invalid_node_type'
                  | 'missing_required_param'
                  | 'unknown_param'
                  | 'invalid_param_type'
                  | 'invalid_enum_value'
                  | 'invalid_output_schema'
                  | 'invalid_edge'
                  | 'dangling_reference'
                  | 'invalid_template'
                  | 'invalid_secret_ref'
                  | 'invalid_usage'
                  | 'invalid_input_schema'
                  | 'workflow_already_exists'
                  | 'workflow_changed'
                  | 'workflow_not_published'
                  | 'idempotency_key_reused'
                  | 'approval_already_decided'
                  | 'run_already_terminal'
                  | 'run_not_finished'
                  | 'bulk_action_active'
                  | 'bulk_count_changed'
                  | 'retention_unavailable'
                  | 'feature_disabled'
                  | 'rate_limited'
                  | 'queue_full'
                  | 'range_too_large'
                  | 'compile_failed'
                  | 'compile_upstream_failed'
                  | 'secrets_unavailable'
                  | 'secret_missing'
                  | 'webhook_signature_missing'
                  | 'webhook_signature_invalid'
                  | 'database_unavailable'
                  | 'database_busy'
                  | 'draining'
                  | 'internal_error';
                details?: {
                  code: string;
                  message: string;
                  path: string;
                }[];
                message: string;
              };
            };
          };
        };
        /** @description Default Response */
        503: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              error: {
                /** @enum {string} */
                code:
                  | 'unauthorized'
                  | 'forbidden'
                  | 'webhook_secret_missing'
                  | 'webhook_secret_invalid'
                  | 'not_found'
                  | 'invalid_request'
                  | 'payload_too_large'
                  | 'unsupported_media_type'
                  | 'invalid_trigger_type'
                  | 'missing_trigger_config'
                  | 'unknown_trigger_config'
                  | 'invalid_cron'
                  | 'dangling_entry'
                  | 'duplicate_node_id'
                  | 'invalid_node_type'
                  | 'missing_required_param'
                  | 'unknown_param'
                  | 'invalid_param_type'
                  | 'invalid_enum_value'
                  | 'invalid_output_schema'
                  | 'invalid_edge'
                  | 'dangling_reference'
                  | 'invalid_template'
                  | 'invalid_secret_ref'
                  | 'invalid_usage'
                  | 'invalid_input_schema'
                  | 'workflow_already_exists'
                  | 'workflow_changed'
                  | 'workflow_not_published'
                  | 'idempotency_key_reused'
                  | 'approval_already_decided'
                  | 'run_already_terminal'
                  | 'run_not_finished'
                  | 'bulk_action_active'
                  | 'bulk_count_changed'
                  | 'retention_unavailable'
                  | 'feature_disabled'
                  | 'rate_limited'
                  | 'queue_full'
                  | 'range_too_large'
                  | 'compile_failed'
                  | 'compile_upstream_failed'
                  | 'secrets_unavailable'
                  | 'secret_missing'
                  | 'webhook_signature_missing'
                  | 'webhook_signature_invalid'
                  | 'database_unavailable'
                  | 'database_busy'
                  | 'draining'
                  | 'internal_error';
                details?: {
                  code: string;
                  message: string;
                  path: string;
                }[];
                message: string;
              };
            };
          };
        };
      };
    };
    delete?: never;
    options?: never;
    head?: never;
    patch?: never;
    trace?: never;
  };
  '/workflows/validate': {
    parameters: {
      query?: never;
      header?: never;
      path?: never;
      cookie?: never;
    };
    get?: never;
    put?: never;
    /** @description Runs the publish validator on the definition in the body and stores nothing. 200 with `valid`, publish's error details and its warnings; a body that is not a definition is a 400, as on create. */
    post: {
      parameters: {
        query?: never;
        header?: never;
        path?: never;
        cookie?: never;
      };
      requestBody: {
        content: {
          'application/json': {
            description?: string;
            entry: string;
            id: string;
            limits: {
              max_ai_tokens?: number;
              max_steps: number;
              timeout_seconds?: number;
            };
            name: string;
            nodes: {
              id: string;
              next?: string | null;
              on_false?: string | null;
              on_true?: string | null;
              params?: {
                [key: string]: unknown;
              };
              type: string;
            }[];
            trigger: {
              catch_up?: string;
              cron?: string;
              dedupe?: boolean;
              overlap?: string;
              priority?: string;
              secret?: string;
              signing_secret?: string;
              timezone?: string;
              type: string;
            };
            usage?: {
              /** @description Sample inputs; each must match input_schema */
              examples?: {
                input: {
                  [key: string]: unknown;
                };
                name: string;
              }[];
              /** @description JSON Schema (draft 2020-12) for `trigger.body`, at most 8 KiB: an object root, and only type, properties, required, additionalProperties, items, enum and const of scalars, format (date, time, date-time, duration, email, hostname, ipv4, ipv6, uri, uuid), size and number limits, title, description and $comment; up to 16 levels, 100 properties and 100 enum values per subschema */
              input_schema?: {
                [key: string]: unknown;
              };
              /** @description What a finished run produces or changes */
              returns?: string;
              /** @description One paragraph: the situation this workflow is for, and what it is not for */
              when_to_use: string;
            };
          };
        };
      };
      responses: {
        /** @description Default Response */
        200: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              errors: {
                code: string;
                message: string;
                path: string;
              }[];
              lint: {
                /** @description templated_url_origin */
                code: string;
                message: string;
                node_id: string;
                path: string;
              }[];
              valid: boolean;
              warnings: {
                code: string;
                message: string;
                path: string;
              }[];
            };
          };
        };
        /** @description Default Response */
        400: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              error: {
                /** @enum {string} */
                code:
                  | 'unauthorized'
                  | 'forbidden'
                  | 'webhook_secret_missing'
                  | 'webhook_secret_invalid'
                  | 'not_found'
                  | 'invalid_request'
                  | 'payload_too_large'
                  | 'unsupported_media_type'
                  | 'invalid_trigger_type'
                  | 'missing_trigger_config'
                  | 'unknown_trigger_config'
                  | 'invalid_cron'
                  | 'dangling_entry'
                  | 'duplicate_node_id'
                  | 'invalid_node_type'
                  | 'missing_required_param'
                  | 'unknown_param'
                  | 'invalid_param_type'
                  | 'invalid_enum_value'
                  | 'invalid_output_schema'
                  | 'invalid_edge'
                  | 'dangling_reference'
                  | 'invalid_template'
                  | 'invalid_secret_ref'
                  | 'invalid_usage'
                  | 'invalid_input_schema'
                  | 'workflow_already_exists'
                  | 'workflow_changed'
                  | 'workflow_not_published'
                  | 'idempotency_key_reused'
                  | 'approval_already_decided'
                  | 'run_already_terminal'
                  | 'run_not_finished'
                  | 'bulk_action_active'
                  | 'bulk_count_changed'
                  | 'retention_unavailable'
                  | 'feature_disabled'
                  | 'rate_limited'
                  | 'queue_full'
                  | 'range_too_large'
                  | 'compile_failed'
                  | 'compile_upstream_failed'
                  | 'secrets_unavailable'
                  | 'secret_missing'
                  | 'webhook_signature_missing'
                  | 'webhook_signature_invalid'
                  | 'database_unavailable'
                  | 'database_busy'
                  | 'draining'
                  | 'internal_error';
                details?: {
                  code: string;
                  message: string;
                  path: string;
                }[];
                message: string;
              };
            };
          };
        };
        /** @description Default Response */
        401: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              error: {
                /** @enum {string} */
                code:
                  | 'unauthorized'
                  | 'forbidden'
                  | 'webhook_secret_missing'
                  | 'webhook_secret_invalid'
                  | 'not_found'
                  | 'invalid_request'
                  | 'payload_too_large'
                  | 'unsupported_media_type'
                  | 'invalid_trigger_type'
                  | 'missing_trigger_config'
                  | 'unknown_trigger_config'
                  | 'invalid_cron'
                  | 'dangling_entry'
                  | 'duplicate_node_id'
                  | 'invalid_node_type'
                  | 'missing_required_param'
                  | 'unknown_param'
                  | 'invalid_param_type'
                  | 'invalid_enum_value'
                  | 'invalid_output_schema'
                  | 'invalid_edge'
                  | 'dangling_reference'
                  | 'invalid_template'
                  | 'invalid_secret_ref'
                  | 'invalid_usage'
                  | 'invalid_input_schema'
                  | 'workflow_already_exists'
                  | 'workflow_changed'
                  | 'workflow_not_published'
                  | 'idempotency_key_reused'
                  | 'approval_already_decided'
                  | 'run_already_terminal'
                  | 'run_not_finished'
                  | 'bulk_action_active'
                  | 'bulk_count_changed'
                  | 'retention_unavailable'
                  | 'feature_disabled'
                  | 'rate_limited'
                  | 'queue_full'
                  | 'range_too_large'
                  | 'compile_failed'
                  | 'compile_upstream_failed'
                  | 'secrets_unavailable'
                  | 'secret_missing'
                  | 'webhook_signature_missing'
                  | 'webhook_signature_invalid'
                  | 'database_unavailable'
                  | 'database_busy'
                  | 'draining'
                  | 'internal_error';
                details?: {
                  code: string;
                  message: string;
                  path: string;
                }[];
                message: string;
              };
            };
          };
        };
        /** @description Default Response */
        403: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              error: {
                /** @enum {string} */
                code:
                  | 'unauthorized'
                  | 'forbidden'
                  | 'webhook_secret_missing'
                  | 'webhook_secret_invalid'
                  | 'not_found'
                  | 'invalid_request'
                  | 'payload_too_large'
                  | 'unsupported_media_type'
                  | 'invalid_trigger_type'
                  | 'missing_trigger_config'
                  | 'unknown_trigger_config'
                  | 'invalid_cron'
                  | 'dangling_entry'
                  | 'duplicate_node_id'
                  | 'invalid_node_type'
                  | 'missing_required_param'
                  | 'unknown_param'
                  | 'invalid_param_type'
                  | 'invalid_enum_value'
                  | 'invalid_output_schema'
                  | 'invalid_edge'
                  | 'dangling_reference'
                  | 'invalid_template'
                  | 'invalid_secret_ref'
                  | 'invalid_usage'
                  | 'invalid_input_schema'
                  | 'workflow_already_exists'
                  | 'workflow_changed'
                  | 'workflow_not_published'
                  | 'idempotency_key_reused'
                  | 'approval_already_decided'
                  | 'run_already_terminal'
                  | 'run_not_finished'
                  | 'bulk_action_active'
                  | 'bulk_count_changed'
                  | 'retention_unavailable'
                  | 'feature_disabled'
                  | 'rate_limited'
                  | 'queue_full'
                  | 'range_too_large'
                  | 'compile_failed'
                  | 'compile_upstream_failed'
                  | 'secrets_unavailable'
                  | 'secret_missing'
                  | 'webhook_signature_missing'
                  | 'webhook_signature_invalid'
                  | 'database_unavailable'
                  | 'database_busy'
                  | 'draining'
                  | 'internal_error';
                details?: {
                  code: string;
                  message: string;
                  path: string;
                }[];
                message: string;
              };
            };
          };
        };
        /** @description Default Response */
        413: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              error: {
                /** @enum {string} */
                code:
                  | 'unauthorized'
                  | 'forbidden'
                  | 'webhook_secret_missing'
                  | 'webhook_secret_invalid'
                  | 'not_found'
                  | 'invalid_request'
                  | 'payload_too_large'
                  | 'unsupported_media_type'
                  | 'invalid_trigger_type'
                  | 'missing_trigger_config'
                  | 'unknown_trigger_config'
                  | 'invalid_cron'
                  | 'dangling_entry'
                  | 'duplicate_node_id'
                  | 'invalid_node_type'
                  | 'missing_required_param'
                  | 'unknown_param'
                  | 'invalid_param_type'
                  | 'invalid_enum_value'
                  | 'invalid_output_schema'
                  | 'invalid_edge'
                  | 'dangling_reference'
                  | 'invalid_template'
                  | 'invalid_secret_ref'
                  | 'invalid_usage'
                  | 'invalid_input_schema'
                  | 'workflow_already_exists'
                  | 'workflow_changed'
                  | 'workflow_not_published'
                  | 'idempotency_key_reused'
                  | 'approval_already_decided'
                  | 'run_already_terminal'
                  | 'run_not_finished'
                  | 'bulk_action_active'
                  | 'bulk_count_changed'
                  | 'retention_unavailable'
                  | 'feature_disabled'
                  | 'rate_limited'
                  | 'queue_full'
                  | 'range_too_large'
                  | 'compile_failed'
                  | 'compile_upstream_failed'
                  | 'secrets_unavailable'
                  | 'secret_missing'
                  | 'webhook_signature_missing'
                  | 'webhook_signature_invalid'
                  | 'database_unavailable'
                  | 'database_busy'
                  | 'draining'
                  | 'internal_error';
                details?: {
                  code: string;
                  message: string;
                  path: string;
                }[];
                message: string;
              };
            };
          };
        };
        /** @description Default Response */
        415: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              error: {
                /** @enum {string} */
                code:
                  | 'unauthorized'
                  | 'forbidden'
                  | 'webhook_secret_missing'
                  | 'webhook_secret_invalid'
                  | 'not_found'
                  | 'invalid_request'
                  | 'payload_too_large'
                  | 'unsupported_media_type'
                  | 'invalid_trigger_type'
                  | 'missing_trigger_config'
                  | 'unknown_trigger_config'
                  | 'invalid_cron'
                  | 'dangling_entry'
                  | 'duplicate_node_id'
                  | 'invalid_node_type'
                  | 'missing_required_param'
                  | 'unknown_param'
                  | 'invalid_param_type'
                  | 'invalid_enum_value'
                  | 'invalid_output_schema'
                  | 'invalid_edge'
                  | 'dangling_reference'
                  | 'invalid_template'
                  | 'invalid_secret_ref'
                  | 'invalid_usage'
                  | 'invalid_input_schema'
                  | 'workflow_already_exists'
                  | 'workflow_changed'
                  | 'workflow_not_published'
                  | 'idempotency_key_reused'
                  | 'approval_already_decided'
                  | 'run_already_terminal'
                  | 'run_not_finished'
                  | 'bulk_action_active'
                  | 'bulk_count_changed'
                  | 'retention_unavailable'
                  | 'feature_disabled'
                  | 'rate_limited'
                  | 'queue_full'
                  | 'range_too_large'
                  | 'compile_failed'
                  | 'compile_upstream_failed'
                  | 'secrets_unavailable'
                  | 'secret_missing'
                  | 'webhook_signature_missing'
                  | 'webhook_signature_invalid'
                  | 'database_unavailable'
                  | 'database_busy'
                  | 'draining'
                  | 'internal_error';
                details?: {
                  code: string;
                  message: string;
                  path: string;
                }[];
                message: string;
              };
            };
          };
        };
        /** @description Default Response */
        500: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              error: {
                /** @enum {string} */
                code:
                  | 'unauthorized'
                  | 'forbidden'
                  | 'webhook_secret_missing'
                  | 'webhook_secret_invalid'
                  | 'not_found'
                  | 'invalid_request'
                  | 'payload_too_large'
                  | 'unsupported_media_type'
                  | 'invalid_trigger_type'
                  | 'missing_trigger_config'
                  | 'unknown_trigger_config'
                  | 'invalid_cron'
                  | 'dangling_entry'
                  | 'duplicate_node_id'
                  | 'invalid_node_type'
                  | 'missing_required_param'
                  | 'unknown_param'
                  | 'invalid_param_type'
                  | 'invalid_enum_value'
                  | 'invalid_output_schema'
                  | 'invalid_edge'
                  | 'dangling_reference'
                  | 'invalid_template'
                  | 'invalid_secret_ref'
                  | 'invalid_usage'
                  | 'invalid_input_schema'
                  | 'workflow_already_exists'
                  | 'workflow_changed'
                  | 'workflow_not_published'
                  | 'idempotency_key_reused'
                  | 'approval_already_decided'
                  | 'run_already_terminal'
                  | 'run_not_finished'
                  | 'bulk_action_active'
                  | 'bulk_count_changed'
                  | 'retention_unavailable'
                  | 'feature_disabled'
                  | 'rate_limited'
                  | 'queue_full'
                  | 'range_too_large'
                  | 'compile_failed'
                  | 'compile_upstream_failed'
                  | 'secrets_unavailable'
                  | 'secret_missing'
                  | 'webhook_signature_missing'
                  | 'webhook_signature_invalid'
                  | 'database_unavailable'
                  | 'database_busy'
                  | 'draining'
                  | 'internal_error';
                details?: {
                  code: string;
                  message: string;
                  path: string;
                }[];
                message: string;
              };
            };
          };
        };
        /** @description Default Response */
        503: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              error: {
                /** @enum {string} */
                code:
                  | 'unauthorized'
                  | 'forbidden'
                  | 'webhook_secret_missing'
                  | 'webhook_secret_invalid'
                  | 'not_found'
                  | 'invalid_request'
                  | 'payload_too_large'
                  | 'unsupported_media_type'
                  | 'invalid_trigger_type'
                  | 'missing_trigger_config'
                  | 'unknown_trigger_config'
                  | 'invalid_cron'
                  | 'dangling_entry'
                  | 'duplicate_node_id'
                  | 'invalid_node_type'
                  | 'missing_required_param'
                  | 'unknown_param'
                  | 'invalid_param_type'
                  | 'invalid_enum_value'
                  | 'invalid_output_schema'
                  | 'invalid_edge'
                  | 'dangling_reference'
                  | 'invalid_template'
                  | 'invalid_secret_ref'
                  | 'invalid_usage'
                  | 'invalid_input_schema'
                  | 'workflow_already_exists'
                  | 'workflow_changed'
                  | 'workflow_not_published'
                  | 'idempotency_key_reused'
                  | 'approval_already_decided'
                  | 'run_already_terminal'
                  | 'run_not_finished'
                  | 'bulk_action_active'
                  | 'bulk_count_changed'
                  | 'retention_unavailable'
                  | 'feature_disabled'
                  | 'rate_limited'
                  | 'queue_full'
                  | 'range_too_large'
                  | 'compile_failed'
                  | 'compile_upstream_failed'
                  | 'secrets_unavailable'
                  | 'secret_missing'
                  | 'webhook_signature_missing'
                  | 'webhook_signature_invalid'
                  | 'database_unavailable'
                  | 'database_busy'
                  | 'draining'
                  | 'internal_error';
                details?: {
                  code: string;
                  message: string;
                  path: string;
                }[];
                message: string;
              };
            };
          };
        };
      };
    };
    delete?: never;
    options?: never;
    head?: never;
    patch?: never;
    trace?: never;
  };
}
export type webhooks = Record<string, never>;
export interface components {
  schemas: never;
  responses: never;
  parameters: never;
  requestBodies: never;
  headers: never;
  pathItems: never;
}
export type $defs = Record<string, never>;
export type operations = Record<string, never>;
