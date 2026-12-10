import type pg from 'pg';

/**
 * Why a unique key may span the whole install instead of one workspace or org (REQ-706).
 * A client-picked name never qualifies: two tenants must be able to use the same one.
 */
export type GlobalKeyKind =
  | 'server_id'
  | 'child_key'
  | 'secret_hash'
  | 'account'
  | 'external_id'
  | 'operator'
  | 'workflow_id'
  | 'org_slug';

export const GLOBAL_KEY_KINDS: Readonly<Record<GlobalKeyKind, string>> = {
  server_id: 'the server picks the value (a prefix and a UUID, or an identity column)',
  child_key: 'it starts with a server-picked parent id, so it is unique inside that parent',
  secret_hash: 'a hash of a random secret; the client never picks it',
  account: 'a person is one account across the install, so their sign-in names are global',
  external_id: 'an id issued by an outside system that is already unique there',
  operator: 'only the install itself writes it, never a tenant request',
  workflow_id:
    'single mode keeps the pack contract’s client id; multi mode picks wf_<ulid> ids (REQ-705)',
  org_slug:
    'an org’s address is global like a user handle, used for display and routes, never authorization (REQ-707)',
};

/** Every unique index allowed to leave out `workspace_id` and `org_id`, by index name. */
export const GLOBAL_KEYS: Readonly<Record<string, GlobalKeyKind>> = {
  account_exports_pkey: 'server_id',
  account_tokens_pkey: 'server_id',
  account_tokens_token_sha256_key: 'secret_hash',
  ai_budget_holds_pkey: 'child_key',
  ai_cost_ledger_pkey: 'child_key',
  ai_enum_drifts_pkey: 'server_id',
  ai_enum_drifts_seq_key: 'server_id',
  ai_health_drifts_pkey: 'server_id',
  ai_health_drifts_seq_key: 'server_id',
  ai_insight_digests_pkey: 'server_id',
  ai_insight_digests_seq_key: 'server_id',
  ai_operator_usage_pkey: 'server_id',
  ai_prices_model_effective_key: 'operator',
  ai_prices_pkey: 'server_id',
  ai_spend_anomalies_pkey: 'server_id',
  ai_spend_anomalies_seq_key: 'server_id',
  api_keys_pkey: 'server_id',
  api_keys_secret_key: 'secret_hash',
  approval_answers_pkey: 'child_key',
  approval_notices_approval_id_kind_number_key: 'child_key',
  approval_notices_pkey: 'server_id',
  approval_receipts_approval_id_key: 'child_key',
  approval_receipts_pkey: 'child_key',
  approval_votes_pkey: 'child_key',
  approvals_pkey: 'server_id',
  approvals_run_seq_key: 'child_key',
  audit_events_pkey: 'server_id',
  backup_records_pkey: 'server_id',
  bulk_action_runs_pkey: 'child_key',
  bulk_actions_pkey: 'server_id',
  demo_runs_pkey: 'child_key',
  demo_visitors_pkey: 'server_id',
  demo_visitors_token_hash_key: 'secret_hash',
  email_outbox_pkey: 'server_id',
  eval_results_pkey: 'child_key',
  eval_runs_pkey: 'server_id',
  jobs_pkey: 'child_key',
  kb_chunks_pkey: 'child_key',
  kb_documents_pkey: 'server_id',
  login_throttle_pkey: 'secret_hash',
  org_billing_stripe_customer_id_key: 'external_id',
  org_billing_stripe_subscription_id_key: 'external_id',
  org_domains_verified_key: 'external_id',
  org_invites_pkey: 'server_id',
  org_member_removals_pkey: 'server_id',
  organizations_pkey: 'server_id',
  organizations_slug_key: 'org_slug',
  pgmigrations_pkey: 'operator',
  projects_pkey: 'server_id',
  rate_limit_buckets_pkey: 'secret_hash',
  run_event_cursors_pkey: 'operator',
  run_events_pkey: 'server_id',
  run_events_run_id_seq_key: 'child_key',
  runs_parent_step_key: 'child_key',
  runs_pkey: 'server_id',
  saml_assertions_seen_pkey: 'external_id',
  sample_captures_token_hash_key: 'secret_hash',
  security_acceptances_pkey: 'server_id',
  sessions_pkey: 'server_id',
  sessions_token_sha256_key: 'secret_hash',
  slack_link_codes_pkey: 'secret_hash',
  steps_idempotency_key_key: 'child_key',
  steps_one_open_per_run: 'child_key',
  steps_pkey: 'server_id',
  steps_run_seq_key: 'child_key',
  stripe_events_pkey: 'external_id',
  support_grants_pkey: 'server_id',
  teams_link_codes_pkey: 'secret_hash',
  terms_acceptances_pkey: 'account',
  totp_enrolments_pkey: 'account',
  user_credentials_pkey: 'account',
  user_identities_pkey: 'account',
  user_identities_user_id_issuer_key: 'account',
  users_email_key: 'account',
  users_pkey: 'server_id',
  waitpoints_pkey: 'server_id',
  waitpoints_run_step_key: 'child_key',
  webhook_deliveries_endpoint_id_event_id_key: 'child_key',
  webhook_deliveries_pkey: 'server_id',
  webhook_endpoints_pkey: 'server_id',
  worker_presence_pkey: 'operator',
  workflow_review_comments_pkey: 'server_id',
  workflow_reviews_pkey: 'server_id',
  workflows_pkey: 'workflow_id',
  workspaces_pkey: 'server_id',
};

export interface NameScopeViolation {
  readonly index: string;
  readonly table: string;
  readonly problem: 'unreviewed_global_key' | 'stale_entry';
  readonly columns: readonly string[];
}

type Queryable = Pick<pg.Pool, 'query'>;

/**
 * Checks every unique index in the migrated schema (REQ-706): its key holds `workspace_id` or
 * `org_id`, or it is reviewed in `GLOBAL_KEYS`. A new install-wide key fails until someone
 * decides it can't let one tenant squat or probe another's names; a reviewed entry whose index
 * is gone or now scoped is reported too, so the list can't go stale.
 */
export async function checkNameScope(
  db: Queryable,
  reviewed: Readonly<Record<string, GlobalKeyKind>> = GLOBAL_KEYS,
): Promise<NameScopeViolation[]> {
  // Partition indexes follow their parent's; expression keys show as their expression text.
  const res = await db.query<{ index: string; table: string; columns: string[] }>(
    `SELECT i.relname AS index, c.relname AS table,
            array(SELECT pg_get_indexdef(ix.indexrelid, k, true)
                  FROM generate_series(1, ix.indnkeyatts) k) AS columns
     FROM pg_index ix
     JOIN pg_class i ON i.oid = ix.indexrelid
     JOIN pg_class c ON c.oid = ix.indrelid
     WHERE ix.indisunique AND c.relnamespace = current_schema()::regnamespace
       AND NOT c.relispartition
     ORDER BY c.relname, i.relname`,
  );
  const out: NameScopeViolation[] = [];
  const unscoped = new Set<string>();
  for (const row of res.rows) {
    if (row.columns.some((c) => c === 'workspace_id' || c === 'org_id')) continue;
    unscoped.add(row.index);
    if (!Object.hasOwn(reviewed, row.index)) {
      out.push({ ...row, problem: 'unreviewed_global_key' });
    }
  }
  // An entry for a dropped index, or one that gained a tenant column, no longer earns its place.
  for (const index of Object.keys(reviewed)) {
    if (!unscoped.has(index)) out.push({ index, table: '', problem: 'stale_entry', columns: [] });
  }
  return out;
}
