import { createHash, randomBytes } from 'node:crypto';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  createApiKeyRepository,
  createDb,
  createPool,
  createRepositories,
  createUnitOfWork,
  DEFAULT_ORG_ID,
  DEFAULT_SCOPE,
  pendingApprovalCount,
  roleBypassesRls,
  WORKSPACE_SETTING,
} from '@relay/db';
import { insertQueuedRun, insertWorkflow, newRunId } from '../../../../../test/harness/builders.js';
import { createTestDatabase, type TestDatabase } from '../../../../../test/harness/test-db.js';

// REQ-219: the api's database role is held to the workspace its transaction names, whatever
// the query says. These tests connect as a real LOGIN member of relay_api, as a deployment does.

const suffix = randomBytes(4).toString('hex');
const API_LOGIN = `relay_api_rls_${suffix}`;
const PASSWORD = randomBytes(12).toString('hex');
const TENANT_TABLES = [
  'workflows',
  'runs',
  'steps',
  'approvals',
  'jobs',
  'project_grants',
  'projects',
  'api_keys',
  'workspace_memberships',
  'workspace_invites',
  'workflow_grants',
  'workspace_keys',
  'secrets',
  'trigger_idempotency_keys',
  'audit_events',
  'audit_seals',
  'workflow_versions',
  'schedules',
  'bulk_actions',
  'bulk_action_runs',
  'workspace_retention',
  'workspace_settings',
  'workflow_ui',
  'workflow_builder_drafts',
  'workflow_samples',
  // Saved workflow test cases (REQ-337).
  'workflow_test_cases',
  // The change feed outbox (REQ-235): policy only, no grant; the api reads it through functions.
  'run_events',
  'run_recoveries',
  // Outbound webhooks (REQ-237).
  'webhook_endpoints',
  'webhook_deliveries',
  // Connections (REQ-460).
  'connections',
  'connection_versions',
  // The workers' OAuth2 token cache (REQ-466): policy only, no api grant.
  'connection_tokens',
  // OAuth2 consents (REQ-466 part two): the api writes them, workers refresh them.
  'connection_grants',
  // Integrations imported from OpenAPI specs (REQ-493).
  'integrations',
  'integration_versions',
  'integration_defs',
  'integration_operations',
  // Integration marks (REQ-511).
  'integration_marks',
  // wait_event waitpoints (REQ-284).
  'waitpoints',
  // Approval policies and votes (REQ-287).
  'approval_policies',
  'approval_votes',
  'approval_answers',
  // Approval receipts (REQ-383).
  'approval_receipts',
  // Reminder and escalation notices (REQ-488 part two).
  'approval_notices',
  // Slack interactive approvals (REQ-461).
  'slack_user_links',
  'slack_link_codes',
  // The AI cost ledger (REQ-281): workers book it, the api reads it.
  'ai_cost_ledger',
  // AI budgets (REQ-417): admins set them, workers read them.
  'ai_budgets',
  // AI spend anomaly flags (REQ-598): the api's sweep records them, members acknowledge them.
  'ai_spend_anomalies',
  // Weekly AI spend digests (REQ-599): the api's weekly check stores them.
  'ai_insight_digests',
  // Daily spend rollups and the days rolled and judged (REQ-598): the api's sweep writes both.
  'ai_spend_daily',
  'ai_spend_anomaly_days',
  // AI step drift flags and judged days (REQ-376): the api's sweep writes both.
  'ai_health_drifts',
  'ai_health_drift_days',
  'ai_health_daily',
  'ai_health_daily_days',
  'ai_enum_daily',
  'ai_enum_daily_days',
  'ai_enum_drifts',
  // AI budget holds (REQ-417 part two): only workers hold and drop them.
  'ai_budget_holds',
  // Where the Teams bot is installed (REQ-462).
  'teams_conversations',
  // Node retry policies (REQ-584): the api writes them, workers read them.
  'retry_policies',
  // The prompt registry (REQ-282): the api's only.
  'prompts',
  'teams_user_links',
  'teams_link_codes',
  // Which workflows a Git repository manages (REQ-504).
  'workflow_git_sources',
  // Each tenant's secret bindings per workflow (REQ-384).
  'workflow_secret_bindings',
  // Review comments on steps (REQ-331).
  'workflow_comments',
  'workflow_examples',
  'workspace_templates',
  // Hosted-trial visitors and the runs they started (REQ-486).
  'demo_visitors',
  'demo_runs',
  // A workspace's run key (REQ-416 part two): the api mints it, workers read it.
  'ai_run_keys',
  // Sample capture sessions (REQ-336).
  'sample_captures',
  // Builder presence and its soft lock (REQ-330).
  'builder_presence',
  'builder_locks',
  // Eval suites (REQ-283): only the api reads and saves them.
  'eval_suites',
  // Eval runs and results (REQ-283 part two): the api queues runs, workers store results.
  'eval_runs',
  'eval_results',
  // Accepted security risks (REQ-602).
  'security_acceptances',
  // A suite's cron schedule (REQ-500): the api keeps it, workers fire it.
  'eval_schedules',
  // Draft reviews and their comments (REQ-591).
  'workflow_reviews',
  'workflow_review_comments',
  // Knowledge bases (REQ-475): the api manages them, the worker searches.
  'knowledge_bases',
  'kb_documents',
  'kb_chunks',
  // Intake holds (REQ-385): only the api places and releases them.
  'workflow_intake_holds',
  // Throttle windows (REQ-266): only workers count starts in them.
  'throttle_buckets',
];
/** The tenant tables the api role holds a grant on. */
const GRANTED_TABLES = TENANT_TABLES.filter(
  (t) =>
    t !== 'run_events' &&
    t !== 'connection_tokens' &&
    t !== 'ai_budget_holds' &&
    t !== 'throttle_buckets',
);

let db: TestDatabase;
let apiPool: pg.Pool;
let homeRun: string;
let otherRun: string;
let otherWf: string;
let freeWf: string;
let definition: unknown;
let keyId: string;
const keyHash = createHash('sha256')
  .update(`rly_test_${randomBytes(16).toString('hex')}`)
  .digest();

function urlAs(login: string): string {
  const u = new URL(db.url);
  u.username = login;
  u.password = PASSWORD;
  return u.toString();
}

async function gate(runId: string, approvalId: string, workspace: string): Promise<void> {
  await db.pool.query(
    `INSERT INTO steps (run_id, step_seq, node_id, node_type, status, workspace_id)
     VALUES ($1, 1, 'gate', 'approval', 'waiting', $2)`,
    [runId, workspace],
  );
  await db.pool.query(
    `INSERT INTO approvals (id, run_id, node_id, step_seq, message, workspace_id)
     VALUES ($1, $2, 'gate', 1, 'm', $3)`,
    [approvalId, runId, workspace],
  );
  await db.pool.query(
    `INSERT INTO waitpoints (id, run_id, workspace_id, node_id, step_seq, event_name, match_key, deadline_at)
     VALUES ($1, $2, $3, 'gate', 1, 'customer.reply', 'k', now() + interval '1 hour')`,
    [approvalId.replace(/^apr_/, 'wpt_'), runId, workspace],
  );
}

/** A refusal by the api's restrictive workspace policy, not by a missing grant (also 42501). */
async function expectRlsDenied(attempt: Promise<unknown>): Promise<void> {
  const err: unknown = await attempt.then(
    () => null,
    (e: unknown) => e,
  );
  expect(err).toMatchObject({ code: '42501' });
  expect(err instanceof Error ? err.message : '').toMatch(
    /row-level security policy "\w+_api_workspace"/,
  );
}

/** Runs `fn` as the api login in a transaction that is always rolled back. */
async function asApi<T>(
  workspace: string | null,
  fn: (c: pg.PoolClient) => Promise<T>,
): Promise<T> {
  const client = await apiPool.connect();
  try {
    await client.query('BEGIN');
    if (workspace !== null) {
      await client.query('SELECT set_config($1, $2, true)', [WORKSPACE_SETTING, workspace]);
    }
    return await fn(client);
  } finally {
    await client.query('ROLLBACK');
    client.release();
  }
}

async function count(c: pg.PoolClient, table: string): Promise<number> {
  const res = await c.query<{ n: number }>(`SELECT count(*)::int AS n FROM ${table}`);
  return res.rows[0]?.n ?? -1;
}

beforeAll(async () => {
  db = await createTestDatabase();
  await db.pool.query(`CREATE ROLE ${API_LOGIN} LOGIN PASSWORD '${PASSWORD}' IN ROLE relay_api`);
  apiPool = new pg.Pool({ connectionString: urlAs(API_LOGIN), max: 2 });
  apiPool.on('error', () => undefined);
  await db.pool.query(
    `INSERT INTO workspaces (id, org_id, name) VALUES ('ws_other', $1, 'Other')`,
    [DEFAULT_ORG_ID],
  );
  await db.pool.query(
    `INSERT INTO projects (id, workspace_id, name) VALUES ('prj_home', 'ws_default', 'Home'),
       ('prj_other', 'ws_other', 'Other')`,
  );
  const homeWf = await insertWorkflow(db.pool);
  homeRun = await insertQueuedRun(db.pool, { workflowId: homeWf });
  await gate(homeRun, 'apr_home', 'ws_default');
  await db.pool.query(
    `INSERT INTO run_recoveries (workspace_id, source_run_id, child_run_id, boundary_seq)
     VALUES ('ws_default', $1, $2, 1)`,
    [homeRun, newRunId()],
  );
  otherWf = await insertWorkflow(db.pool, { workspaceId: 'ws_other' });
  otherRun = newRunId();
  await db.pool.query(
    `INSERT INTO runs (id, workflow_id, definition_snapshot, trigger_type, workspace_id)
     SELECT $1, id, definition, 'manual', workspace_id FROM workflows WHERE id = $2`,
    [otherRun, otherWf],
  );
  await db.pool.query(
    `INSERT INTO jobs (run_id, state, workspace_id) VALUES ($1, 'ready', 'ws_other')`,
    [otherRun],
  );
  await gate(otherRun, 'apr_other', 'ws_other');
  // A trigger key in each workspace (REQ-229), so its table has rows to hide.
  await db.pool.query(
    `INSERT INTO trigger_idempotency_keys
       (workspace_id, workflow_id, idempotency_key, request_sha256, run_id)
     VALUES ('ws_default', $1, 'k-home', $3, $2), ('ws_other', $4, 'k-other', $3, $5)`,
    [homeWf, homeRun, keyHash, otherWf, otherRun],
  );
  // An approval policy and a vote in each workspace (REQ-287).
  await db.pool.query(
    `INSERT INTO approval_policies
       (workspace_id, workflow_id, node_id, version, required_approvals, created_by)
     VALUES ('ws_default', $1, 'gate', 1, 2, 'usr_x'), ('ws_other', $2, 'gate', 1, 2, 'usr_x')`,
    [homeWf, otherWf],
  );
  await db.pool.query(
    `INSERT INTO approval_votes (approval_id, workspace_id, user_id, role)
     VALUES ('apr_home', 'ws_default', 'usr_x', 'approver'),
            ('apr_other', 'ws_other', 'usr_x', 'approver')`,
  );
  await db.pool.query(
    `INSERT INTO approval_answers (approval_id, workspace_id, author, decision, policy_version, answers)
     VALUES ('apr_home', 'ws_default', 'usr_x', 'approved', 1, '{}'),
            ('apr_other', 'ws_other', 'usr_x', 'approved', 1, '{}')`,
  );
  await db.pool.query(
    `INSERT INTO approval_receipts (run_id, chain_index, approval_id, workspace_id, step_seq,
       decision, decided_by, decided_at, context_sha256, context_verified, receipt_sha256)
     VALUES ($1, 1, 'apr_home', 'ws_default', 1, 'approved', 'usr_x', '2026-12-08T00:00:00Z',
             repeat('a', 64), false, repeat('b', 64)),
            ($2, 1, 'apr_other', 'ws_other', 1, 'approved', 'usr_x', '2026-12-08T00:00:00Z',
             repeat('a', 64), false, repeat('b', 64))`,
    [homeRun, otherRun],
  );
  await db.pool.query(
    `INSERT INTO approval_notices (approval_id, workspace_id, kind, number)
     VALUES ('apr_home', 'ws_default', 'reminder', 1), ('apr_other', 'ws_other', 'reminder', 1)`,
  );
  await db.pool.query(
    `INSERT INTO security_acceptances (id, workspace_id, code, subject, reason, accepted_by)
     VALUES ('acc_home', 'ws_default', 'demo_token_accepted', 'platform|||', 'r', 'usr_x'),
            ('acc_other', 'ws_other', 'demo_token_accepted', 'platform|||', 'r', 'usr_x')`,
  );
  await db.pool.query(
    `INSERT INTO workflow_reviews (id, workspace_id, workflow_id, definition_sha256, requested_by)
     VALUES ('rev_home', 'ws_default', $1, repeat('a', 64), 'usr_x'),
            ('rev_other', 'ws_other', $2, repeat('a', 64), 'usr_x')`,
    [homeWf, otherWf],
  );
  await db.pool.query(
    `INSERT INTO workflow_review_comments (id, workspace_id, review_id, author, body)
     VALUES ('rvc_home', 'ws_default', 'rev_home', 'usr_x', 'c'),
            ('rvc_other', 'ws_other', 'rev_other', 'usr_x', 'c')`,
  );
  await db.pool.query(
    `INSERT INTO workflow_intake_holds (workspace_id, workflow_id, held_by)
     VALUES ('ws_default', $1, 'usr_x'), ('ws_other', $2, 'usr_x')`,
    [homeWf, otherWf],
  );
  // A schedule in each workspace (REQ-233), so the scheduler's claim sees only its own.
  await db.pool.query(
    `INSERT INTO schedules (workspace_id, workflow_id, cron, next_fire_at)
     VALUES ('ws_default', $1, '*/5 * * * *', now()), ('ws_other', $2, '*/5 * * * *', now())`,
    [homeWf, otherWf],
  );
  // A bulk action with one item in each workspace (REQ-232), so the processor claims only its own.
  await db.pool.query(
    `INSERT INTO bulk_actions (id, workspace_id, action, filter, version, total, actor_type, channel)
     VALUES ('bulk_home', 'ws_default', 'cancel', '{}', NULL, 1, 'system', 'api'),
            ('bulk_other', 'ws_other', 'cancel', '{}', NULL, 1, 'system', 'api')`,
  );
  await db.pool.query(
    `INSERT INTO bulk_action_runs (bulk_action_id, workspace_id, run_id, seq)
     VALUES ('bulk_home', 'ws_default', $1, 0), ('bulk_other', 'ws_other', $2, 0)`,
    [homeRun, otherRun],
  );
  // A retention setting in each workspace (REQ-267), so the api reads and sets only its own.
  await db.pool.query(
    `INSERT INTO workspace_retention (workspace_id, run_retention_days)
     VALUES ('ws_default', 30), ('ws_other', 7)`,
  );
  await db.pool.query(
    `INSERT INTO workspace_settings (workspace_id, key, value, version, changed_by)
     VALUES ('ws_default', 'hook_ip', '1', 1, 'admin'), ('ws_other', 'hook_ip', '2', 1, 'admin')`,
  );
  // Builder metadata in each workspace (REQ-313), so the editor reads and saves only its own.
  await db.pool.query(
    `INSERT INTO workflow_ui (workspace_id, workflow_id, ui) VALUES ('ws_default', $1, '{}'), ('ws_other', $2, '{}')`,
    [homeWf, otherWf],
  );
  // And a builder sample in each (REQ-334).
  await db.pool.query(
    `INSERT INTO workflow_samples (workspace_id, workflow_id, id, kind, name, data, expires_at)
     VALUES ('ws_default', $1, 'smp_home', 'trigger', 'home', '{}', now() + interval '1 day'),
            ('ws_other', $2, 'smp_other', 'trigger', 'other', '{}', now() + interval '1 day')`,
    [homeWf, otherWf],
  );
  // And a capture session in each (REQ-336).
  await db.pool.query(
    `INSERT INTO sample_captures (workspace_id, workflow_id, id, token_hash, name, expires_at)
     VALUES ('ws_default', $1, 'cap_' || repeat('a', 24), sha256('home'), 'home', now() + interval '10 minutes'),
            ('ws_other', $2, 'cap_' || repeat('b', 24), sha256('other'), 'other', now() + interval '10 minutes')`,
    [homeWf, otherWf],
  );
  // And a comment in each (REQ-331).
  await db.pool.query(
    `INSERT INTO workflow_comments (workspace_id, workflow_id, id, node_id, body, author, author_label)
     VALUES ('ws_default', $1, 'cmt_' || repeat('a', 24), 'n', 'home', 'demo_token', 'Demo token'),
            ('ws_other', $2, 'cmt_' || repeat('b', 24), 'n', 'other', 'demo_token', 'Demo token')`,
    [homeWf, otherWf],
  );
  // And a saved test case in each (REQ-337).
  await db.pool.query(
    `INSERT INTO workflow_test_cases (workspace_id, workflow_id, name, body)
     VALUES ('ws_default', $1, 'home', '{}'), ('ws_other', $2, 'other', '{}')`,
    [homeWf, otherWf],
  );
  // And an example tag in each (REQ-346).
  await db.pool.query(
    `INSERT INTO workflow_examples (workspace_id, workflow_id, template_id, loaded_sha256)
     VALUES ('ws_default', $1, 'tpl_home', sha256('home')), ('ws_other', $2, 'tpl_other', sha256('other'))`,
    [homeWf, otherWf],
  );
  // And a saved template in each (REQ-345).
  await db.pool.query(
    `INSERT INTO workspace_templates (workspace_id, id, name, manifest, manifest_sha256, source_workflow_id)
     VALUES ('ws_default', 'home', 'home', '{}', repeat('0', 64), $1),
            ('ws_other', 'other', 'other', '{}', repeat('0', 64), $2)`,
    [homeWf, otherWf],
  );
  // And a builder draft in each (REQ-314).
  await db.pool.query(
    `INSERT INTO workflow_builder_drafts (workspace_id, workflow_id, definition, ui, base_sha256)
     VALUES ('ws_default', $1, '{}', '{}', repeat('0', 64)), ('ws_other', $2, '{}', '{}', repeat('0', 64))`,
    [homeWf, otherWf],
  );
  // And a presence row and a lock in each (REQ-330).
  await db.pool.query(
    `INSERT INTO builder_presence (workspace_id, workflow_id, principal, label)
     VALUES ('ws_default', $1, 'user:home', 'home'), ('ws_other', $2, 'user:other', 'other')`,
    [homeWf, otherWf],
  );
  await db.pool.query(
    `INSERT INTO builder_locks (workspace_id, workflow_id, holder, holder_label, expires_at)
     VALUES ('ws_default', $1, 'user:home', 'home', now() + interval '30 seconds'),
            ('ws_other', $2, 'user:other', 'other', now() + interval '30 seconds')`,
    [homeWf, otherWf],
  );
  // A home workflow with no runs, so it may be written and moved; the api can write workflows.
  freeWf = await insertWorkflow(db.pool, { status: 'draft' });
  const def = await db.pool.query<{ definition: unknown }>(
    'SELECT definition FROM workflows WHERE id = $1',
    [freeWf],
  );
  definition = def.rows[0]?.definition;
  const key = await createApiKeyRepository(createDb(db.pool), { workspaceId: 'ws_other' }).create({
    id: `key_${suffix}`,
    name: 'other',
    prefix: 'rly_test_abcdefgh',
    secretSha256: keyHash,
    scopes: ['runs:read'],
    createdByUserId: null,
    expiresAt: null,
  });
  keyId = key.id;
  // One sealed secret in each workspace (REQ-223); the bytes stand in for real ciphertext.
  for (const ws of ['ws_default', 'ws_other']) {
    await db.pool.query(
      `INSERT INTO workspace_keys (workspace_id, kek_id, wrapped_key) VALUES ($1, '0123456789abcdef', '\\x00')`,
      [ws],
    );
    await db.pool.query(
      `INSERT INTO secrets (workspace_id, name, version, ciphertext) VALUES ($1, 'TOKEN', 1, '\\x00')`,
      [ws],
    );
    // One connection with one sealed version in each workspace (REQ-460), in one statement so the
    // deferred pointer from the connection to its version holds at commit.
    await db.pool.query(
      `WITH c AS (
         INSERT INTO connections (workspace_id, name, type, current_version)
         VALUES ($1, 'CRM', 'bearer', 1)
       )
       INSERT INTO connection_versions
         (workspace_id, name, version, type, config, allowed_origins, secrets_from, ciphertext)
       VALUES ($1, 'CRM', 1, 'bearer', '{}', ARRAY['https://crm.example:443'], 1, '\\x00')`,
      [ws],
    );
    // Its token cache row (REQ-466), which only workers read.
    await db.pool.query(
      `INSERT INTO connection_tokens (workspace_id, name, version) VALUES ($1, 'CRM', 1)`,
      [ws],
    );
    // Its consent row (REQ-466 part two), revoked so it holds no token.
    await db.pool.query(
      `INSERT INTO connection_grants (workspace_id, name, client_id, token_url, granted_version,
         status, revoked_reason, revoked_at)
       VALUES ($1, 'CRM', 'relay', 'https://auth.example/token', 1, 'revoked', 'disconnected', now())`,
      [ws],
    );
    // One imported integration with one def and one operation in each workspace (REQ-493).
    await db.pool.query(
      `WITH i AS (
         INSERT INTO integrations (workspace_id, name, current_version) VALUES ($1, 'Pets', 1)
       ), v AS (
         INSERT INTO integration_versions (workspace_id, name, version, openapi, title, api_version,
           servers, spec_sha256, operation_count, skipped, warnings)
         VALUES ($1, 'Pets', 1, '3.1.0', 'Pets', '1', '{}', repeat('a', 64), 1, '[]', '[]')
       ), d AS (
         INSERT INTO integration_defs (workspace_id, name, version, def_name, schema)
         VALUES ($1, 'Pets', 1, 'Pet', '{}')
       )
       INSERT INTO integration_operations (workspace_id, name, version, operation_id, seq, method,
         path, title, params_schema, output_schema, params_check, output_check, def_names)
       VALUES ($1, 'Pets', 1, 'listPets', 0, 'get', '/pets', 'List pets', '{}', 'true', '{}', '{}',
         '{Pet}')`,
      [ws],
    );
    // An uploaded mark for that integration in each workspace (REQ-511).
    await db.pool.query(
      `INSERT INTO integration_marks (workspace_id, name, light, sha256)
       VALUES ($1, 'Pets', '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1 1"/>', repeat('a', 64))`,
      [ws],
    );
    // A webhook endpoint and one delivery in each workspace (REQ-237).
    const n = ws === 'ws_default' ? '1' : '2';
    await db.pool.query(
      `INSERT INTO webhook_endpoints (id, workspace_id, url, event_types, secret_ciphertext)
       VALUES ($1, $2, 'https://example.com/hook', '{run.succeeded}', '\\x00')`,
      [`whk_${n.repeat(24)}`, ws],
    );
    await db.pool.query(
      `INSERT INTO webhook_deliveries (id, workspace_id, endpoint_id, event_id, event_type, payload)
       VALUES ($1, $2, $3, '1-1', 'run.succeeded', '{}')`,
      [`msg_${n.repeat(24)}`, ws, `whk_${n.repeat(24)}`],
    );
  }
  // A member of each workspace, each raised on a workflow of their own workspace (REQ-213).
  await db.pool.query(
    `INSERT INTO workspace_invites (workspace_id, id, email, role, token_sha256, expires_at)
     VALUES ('ws_other', 'inv_other', 'other@example.com', 'viewer', $1, now() + interval '1 day')`,
    [Buffer.alloc(32, 1)],
  );
  await db.pool.query(
    `INSERT INTO users (id, email) VALUES ('usr_rls_home', 'home@example.com'),
       ('usr_rls_other', 'other@example.com')`,
  );
  await db.pool.query(
    `INSERT INTO workspace_memberships (workspace_id, user_id, role)
     VALUES ('ws_default', 'usr_rls_home', 'viewer'), ('ws_other', 'usr_rls_other', 'viewer')`,
  );
  await db.pool.query(
    `INSERT INTO workflow_grants (workspace_id, workflow_id, user_id, role)
     VALUES ('ws_default', $1, 'usr_rls_home', 'editor'), ('ws_other', $2, 'usr_rls_other', 'editor')`,
    [homeWf, otherWf],
  );
  // A Slack link and a link code in each workspace (REQ-461).
  await db.pool.query(
    `INSERT INTO slack_user_links (workspace_id, slack_team_id, slack_user_id, user_id)
     VALUES ('ws_default', 'T1', 'U1', 'usr_rls_home'), ('ws_other', 'T1', 'U1', 'usr_rls_other')`,
  );
  await db.pool.query(
    `INSERT INTO slack_link_codes
       (code_hash, workspace_id, slack_team_id, slack_user_id, slack_user_name, slack_team_domain, expires_at)
     VALUES ($1, 'ws_default', 'T1', 'U2', 'u', 't', now() + interval '10 minutes'),
            ($2, 'ws_other', 'T1', 'U2', 'u', 't', now() + interval '10 minutes')`,
    [Buffer.alloc(32, 7), Buffer.alloc(32, 8)],
  );
  // A Teams conversation the bot is in, in each workspace (REQ-462).
  await db.pool.query(
    `INSERT INTO teams_conversations
       (workspace_id, tenant_id, conversation_id, conversation_type, service_url, name)
     VALUES ('ws_default', '11111111-2222-3333-4444-555555555555', '19:a@thread.tacv2', 'channel',
             'https://smba.trafficmanager.net/emea/', 'General'),
            ('ws_other', '11111111-2222-3333-4444-555555555555', '19:a@thread.tacv2', 'channel',
             'https://smba.trafficmanager.net/emea/', 'General')`,
  );
  // A Teams link and a link code in each workspace (REQ-462 part three).
  await db.pool.query(
    `INSERT INTO teams_user_links (workspace_id, tenant_id, aad_object_id, user_id)
     VALUES ('ws_default', '11111111-2222-3333-4444-555555555555',
             '00000000-0000-4000-8000-000000000001', 'usr_rls_home'),
            ('ws_other', '11111111-2222-3333-4444-555555555555',
             '00000000-0000-4000-8000-000000000001', 'usr_rls_other')`,
  );
  await db.pool.query(
    `INSERT INTO teams_link_codes
       (code_hash, workspace_id, tenant_id, aad_object_id, user_name, expires_at)
     VALUES ($1, 'ws_default', '11111111-2222-3333-4444-555555555555',
             '00000000-0000-4000-8000-000000000002', 'u', now() + interval '10 minutes'),
            ($2, 'ws_other', '11111111-2222-3333-4444-555555555555',
             '00000000-0000-4000-8000-000000000002', 'u', now() + interval '10 minutes')`,
    [Buffer.alloc(32, 9), Buffer.alloc(32, 10)],
  );
  // A hosted-trial visitor and a run they started, in each workspace (REQ-486).
  await db.pool.query(
    `INSERT INTO demo_visitors (id, workspace_id, token_hash, address_hash, expires_at)
     VALUES ('dv_00000000-0000-4000-8000-000000000001', 'ws_default', $1, $1, now() + interval '1 day'),
            ('dv_00000000-0000-4000-8000-000000000002', 'ws_other', $2, $2, now() + interval '1 day')`,
    [Buffer.alloc(32, 11), Buffer.alloc(32, 12)],
  );
  await db.pool.query(
    `INSERT INTO demo_runs (run_id, workspace_id, visitor_id)
     VALUES ($1, 'ws_default', 'dv_00000000-0000-4000-8000-000000000001'),
            ($2, 'ws_other', 'dv_00000000-0000-4000-8000-000000000002')`,
    [homeRun, otherRun],
  );
  // A minted run key in each workspace (REQ-416 part two).
  await db.pool.query(
    `INSERT INTO ai_run_keys (workspace_id, key_id, ciphertext, generation, minted_at)
     VALUES ('ws_default', 'run:ws_default', '\\x00', 1, now()),
            ('ws_other', 'run:ws_other', '\\x00', 1, now())`,
  );
  // A booked model call in each workspace (REQ-281); the ledger has no key to runs.
  await db.pool.query(
    `INSERT INTO ai_cost_ledger (workspace_id, workflow_id, run_id, step_seq, attempt, call_no,
       node_id, model_requested, model_returned, prompt_tokens, completion_tokens, cost_source)
     VALUES ('ws_default', 'wf_home', 'run_rls_home', 1, 1, 1, 'ai', 'm', 'm', 1, 1, 'unpriced'),
            ('ws_other', 'wf_other', 'run_rls_other', 1, 1, 1, 'ai', 'm', 'm', 1, 1, 'unpriced')`,
  );
  // A budget in each workspace (REQ-417).
  await db.pool.query(
    `INSERT INTO ai_budgets (workspace_id, scope, limit_micros)
     VALUES ('ws_default', 'workspace', 1000000), ('ws_other', 'workspace', 2000000)`,
  );
  // An eval suite in each workspace (REQ-283).
  await db.pool.query(
    `INSERT INTO eval_suites (workspace_id, name, version, prompt, output_schema, cases)
     VALUES ('ws_default', 'home', 1, 'p', '{}', '[{"id":"a","input":{},"expected":{"x":1}}]'),
            ('ws_other', 'other', 1, 'p', '{}', '[{"id":"a","input":{},"expected":{"x":1}}]')`,
  );
  // An eval run with one result in each workspace (REQ-283 part two).
  await db.pool.query(
    `INSERT INTO eval_runs (id, workspace_id, suite_name, suite_version, cases_total)
     VALUES ('evr_00000000-0000-4000-8000-000000000001', 'ws_default', 'home', 1, 1),
            ('evr_00000000-0000-4000-8000-000000000002', 'ws_other', 'other', 1, 1)`,
  );
  await db.pool.query(
    `INSERT INTO eval_results (run_id, workspace_id, case_index, case_id, outcome, output)
     VALUES ('evr_00000000-0000-4000-8000-000000000001', 'ws_default', 0, 'a', 'pass', '{}'),
            ('evr_00000000-0000-4000-8000-000000000002', 'ws_other', 0, 'a', 'pass', '{}')`,
  );
  // An eval schedule in each workspace (REQ-500).
  await db.pool.query(
    `INSERT INTO eval_schedules (workspace_id, suite_name, cron, next_fire_at)
     VALUES ('ws_default', 'home', '0 * * * *', now()), ('ws_other', 'other', '0 * * * *', now())`,
  );
  // A spend anomaly flag in each workspace (REQ-598).
  await db.pool.query(
    `INSERT INTO ai_spend_anomalies (id, workspace_id, subject_kind, subject, day, metric,
       value_micros, median_micros, score, driver, factors)
     VALUES ($1, 'ws_default', 'workflow', 'wf_home', '2026-12-01', 'daily_spend', 9, 1, 5, 'unclear', '{}'),
            ($2, 'ws_other', 'workflow', 'wf_other', '2026-12-01', 'daily_spend', 9, 1, 5, 'unclear', '{}')`,
    [`san_${'a'.repeat(32)}`, `san_${'b'.repeat(32)}`],
  );
  // A weekly insight digest in each workspace (REQ-599).
  await db.pool.query(
    `INSERT INTO ai_insight_digests (id, workspace_id, week_from, week_to, insights)
     VALUES ($1, 'ws_default', '2026-11-30', '2026-12-06', '{}'),
            ($2, 'ws_other', '2026-11-30', '2026-12-06', '{}')`,
    [`aid_${'a'.repeat(32)}`, `aid_${'b'.repeat(32)}`],
  );
  await db.pool.query(
    `INSERT INTO ai_spend_anomaly_days (workspace_id, day)
     VALUES ('ws_default', '2026-12-01'), ('ws_other', '2026-12-01')`,
  );
  await db.pool.query(
    `INSERT INTO ai_spend_daily (workspace_id, day, subject_kind, subject, cost_micros, runs, calls,
       tokens, later_calls, fallback_calls, top_model)
     VALUES ('ws_default', '2026-12-01', 'workflow', 'wf_home', 9, 1, 1, 1, 0, 0, 'm'),
            ('ws_other', '2026-12-01', 'workflow', 'wf_other', 9, 1, 1, 1, 0, 0, 'm')`,
  );
  // An ai step drift flag and a judged day in each workspace (REQ-376).
  await db.pool.query(
    `INSERT INTO ai_health_drifts (id, workspace_id, workflow_id, node_id, day, steps, troubled,
       baseline_steps, baseline_troubled)
     VALUES ($1, 'ws_default', 'wf_home', 'pick', '2026-12-01', 20, 6, 50, 5),
            ($2, 'ws_other', 'wf_other', 'pick', '2026-12-01', 20, 6, 50, 5)`,
    [`adr_${'a'.repeat(32)}`, `adr_${'b'.repeat(32)}`],
  );
  await db.pool.query(
    `INSERT INTO ai_health_drift_days (workspace_id, day, flags)
     VALUES ('ws_default', '2026-12-01', 1), ('ws_other', '2026-12-01', 1)`,
  );
  // An enum rollup row and an enum drift flag in each workspace (REQ-376, D-1930).
  await db.pool.query(
    `INSERT INTO ai_enum_daily_days (workspace_id, day)
     VALUES ('ws_default', '2026-12-01'), ('ws_other', '2026-12-01')`,
  );
  await db.pool.query(
    `INSERT INTO ai_enum_daily (workspace_id, day, workflow_id, node_id, field, value, count)
     VALUES ('ws_default', '2026-12-01', 'wf_home', 'pick', 'queue', '"a"', 3),
            ('ws_other', '2026-12-01', 'wf_other', 'pick', 'queue', '"a"', 3)`,
  );
  await db.pool.query(
    `INSERT INTO ai_enum_drifts (id, workspace_id, workflow_id, node_id, day, field, value, count,
       total, baseline_count, baseline_total)
     VALUES ($1, 'ws_default', 'wf_home', 'pick', '2026-12-01', 'queue', '"a"', 8, 20, 1, 50),
            ($2, 'ws_other', 'wf_other', 'pick', '2026-12-01', 'queue', '"a"', 8, 20, 1, 50)`,
    [`aed_${'a'.repeat(32)}`, `aed_${'b'.repeat(32)}`],
  );
  // A rolled-up day and one node's rollup in each workspace (#778).
  await db.pool.query(
    `INSERT INTO ai_health_daily_days (workspace_id, day)
     VALUES ('ws_default', '2026-12-01'), ('ws_other', '2026-12-01');
     INSERT INTO ai_health_daily (workspace_id, day, workflow_id, node_id, steps, troubled)
     VALUES ('ws_default', '2026-12-01', 'wf_home', 'pick', 20, 6),
            ('ws_other', '2026-12-01', 'wf_other', 'pick', 20, 6)`,
  );
  // A knowledge base with one document and chunk in each workspace (REQ-475).
  await db.pool.query(
    `INSERT INTO knowledge_bases (workspace_id, name, embedding_model)
     VALUES ('ws_default', 'kb', 'm'), ('ws_other', 'kb', 'm');
     INSERT INTO kb_documents (workspace_id, kb_name, title, bytes, chunk_count)
     VALUES ('ws_default', 'kb', 'home', 1, 1), ('ws_other', 'kb', 'other', 1, 1);
     INSERT INTO kb_chunks (workspace_id, kb_name, document_id, seq, text, embedding)
     SELECT workspace_id, kb_name, id, 0, title, ('[1' || repeat(',0', 1535) || ']')::vector FROM kb_documents`,
  );
  // A retry policy in each workspace (REQ-584).
  await db.pool.query(
    `INSERT INTO retry_policies
       (workspace_id, workflow_id, node_id, version, max_attempts, base_ms, cap_ms, retry_on, created_by)
     VALUES ('ws_default', $1, 'call', 1, 2, 100, 100, '{}', 'usr_x'),
            ('ws_other', $2, 'call', 1, 2, 100, 100, '{}', 'usr_x')`,
    [homeWf, otherWf],
  );
  // A prompt in each workspace (REQ-282).
  await db.pool.query(
    `INSERT INTO prompts (workspace_id, name, version, hash, body, created_by)
     VALUES ('ws_default', 'p', 1, $1, 'home', 'usr_x'), ('ws_other', 'p', 1, $1, 'other', 'usr_x')`,
    ['c'.repeat(64)],
  );
  // A Git link in each workspace (REQ-504).
  await db.pool.query(
    `INSERT INTO workflow_git_sources (workspace_id, workflow_id, repository, path, ref, commit_sha, updated_by)
     VALUES ('ws_default', $1, 'https://example.com/r', 'relay/workflows/a.json', 'main', $3, 'usr_x'),
            ('ws_other', $2, 'https://example.com/r', 'relay/workflows/b.json', 'main', $3, 'usr_x')`,
    [homeWf, otherWf, 'a'.repeat(40)],
  );
  // A tenant binding in each workspace (REQ-384).
  await db.pool.query(
    `INSERT INTO workflow_secret_bindings (workspace_id, workflow_id, tenant, name, bound_to, updated_by)
     VALUES ('ws_default', $1, 'acme', 'KEY', 'KEY_ACME', 'usr_x'),
            ('ws_other', $2, 'acme', 'KEY', 'KEY_ACME', 'usr_x')`,
    [homeWf, otherWf],
  );
  // A live hold in each workspace (REQ-417 part two).
  await db.pool.query(
    `INSERT INTO ai_budget_holds (run_id, step_seq, attempt, workspace_id, workflow_id, hold_micros, expires_at)
     VALUES ('run_rls_home', 1, 1, 'ws_default', 'wf_home', 1, now() + interval '1 hour'),
            ('run_rls_other', 1, 1, 'ws_other', 'wf_other', 1, now() + interval '1 hour')`,
  );
  // An open throttle window in each workspace (REQ-266).
  await db.pool.query(
    `INSERT INTO throttle_buckets (workspace_id, throttle_key, period_ms, window_start, window_end, starts)
     VALUES ('ws_default', 'k', 60000, date_bin('1 minute', now(), timestamptz '2000-01-01 00:00:00+00'),
             date_bin('1 minute', now(), timestamptz '2000-01-01 00:00:00+00') + interval '1 minute', 1),
            ('ws_other', 'k', 60000, date_bin('1 minute', now(), timestamptz '2000-01-01 00:00:00+00'),
             date_bin('1 minute', now(), timestamptz '2000-01-01 00:00:00+00') + interval '1 minute', 1)`,
  );
  // A project grant in each workspace (REQ-451).
  await db.pool.query(
    `INSERT INTO project_grants (workspace_id, project_id, user_id, role, created_by)
     VALUES ('ws_default', 'prj_home', 'usr_rls_home', 'viewer', 'usr_rls_home'),
            ('ws_other', 'prj_other', 'usr_rls_other', 'viewer', 'usr_rls_other')`,
  );
  // An audit event and a seal in each workspace (REQ-215).
  await db.pool.query(
    `INSERT INTO audit_events (workspace_id, actor_type, channel, area, action, outcome)
     VALUES ('ws_default', 'system', 'cli', 'members', 'role_changed', 'success'),
            ('ws_other', 'system', 'cli', 'members', 'role_changed', 'success')`,
  );
  await db.pool.query(
    `INSERT INTO audit_seals (workspace_id, seq, tx_from, tx_to, event_count, first_id, last_id, hash)
     VALUES ('ws_default', 1, '1', '2', 1, 1, 1, $1), ('ws_other', 1, '1', '2', 1, 2, 2, $1)`,
    [Buffer.alloc(32)],
  );
});
afterAll(async () => {
  await apiPool.end();
  await db.pool.query(`DROP ROLE IF EXISTS ${API_LOGIN}`);
  await db.drop();
});

describe('workspace row-level security', () => {
  it('REQ-701: a relay_api login is held by the policies, the migrating owner is not', async () => {
    expect(await roleBypassesRls(createDb(apiPool))).toBe(false);
    expect(await roleBypassesRls(createDb(db.pool))).toBe(true);
  });

  it('REQ-219: every table with a workspace_id has RLS on and a restrictive workspace policy for the api', async () => {
    const tables = await db.pool.query<{ table_name: string }>(
      `SELECT table_name FROM information_schema.columns col
       JOIN pg_class c ON c.relname = col.table_name AND c.relnamespace = current_schema()::regnamespace
       WHERE table_schema = current_schema() AND column_name = 'workspace_id'
         AND NOT c.relispartition ORDER BY 1`,
    );
    // Audit partitions are reached only through their parent, whose policies apply; the api holds
    // no privilege on a partition itself (REQ-215).
    const parts = await db.pool.query<{ relname: string; api: boolean }>(
      `SELECT c.relname, has_table_privilege('relay_api', c.oid, 'SELECT,INSERT,UPDATE,DELETE') AS api
       FROM pg_inherits i JOIN pg_class c ON c.oid = i.inhrelid
       WHERE i.inhparent = 'audit_events'::regclass`,
    );
    expect(parts.rows.length).toBeGreaterThan(1);
    for (const p of parts.rows) expect(p, p.relname).toEqual({ relname: p.relname, api: false });
    // A new tenant table fails here until its migration adds the same policies.
    expect(tables.rows.map((r) => r.table_name)).toEqual([...TENANT_TABLES].sort());
    const res = await db.pool.query<{ relname: string; on: boolean; forced: boolean; n: number }>(
      `SELECT c.relname, c.relrowsecurity AS on, c.relforcerowsecurity AS forced,
              (SELECT count(*)::int FROM pg_policy p
               WHERE p.polrelid = c.oid AND NOT p.polpermissive AND p.polcmd = '*'
                 AND p.polroles = ARRAY['relay_api'::regrole::oid]
                 AND pg_get_expr(p.polqual, p.polrelid) = $2
                 AND pg_get_expr(p.polwithcheck, p.polrelid) = $2) AS n
       FROM pg_class c WHERE c.relname = ANY($1) AND c.relnamespace = current_schema()::regnamespace
       ORDER BY 1`,
      [TENANT_TABLES, "(workspace_id = current_setting('relay.workspace_id'::text, true))"],
    );
    for (const row of res.rows) {
      expect(row, row.relname).toEqual({ relname: row.relname, on: true, forced: false, n: 1 });
    }
    expect(res.rows).toHaveLength(TENANT_TABLES.length);
  });

  it('REQ-219: with no workspace set, the api sees no tenant rows and can write none', async () => {
    for (const table of TENANT_TABLES) {
      const owner = await db.pool.query<{ n: number }>(`SELECT count(*)::int AS n FROM ${table}`);
      expect(owner.rows[0]?.n, table).toBeGreaterThan(0);
    }
    await asApi(null, async (c) => {
      for (const table of GRANTED_TABLES) expect(await count(c, table), table).toBe(0);
      const upd = await c.query(`UPDATE runs SET status = 'failed' WHERE id = $1`, [homeRun]);
      expect(upd.rowCount).toBe(0);
    });
    await expectRlsDenied(
      asApi(null, (c) =>
        c.query(
          `INSERT INTO workflows (id, name, status, definition, workspace_id)
           VALUES ('wf_rls_none', 'x', 'draft', $1, 'ws_default')`,
          [definition],
        ),
      ),
    );
  });

  it('REQ-430: runtime settings are invisible without scope and cannot cross workspaces', async () => {
    expect(await asApi(null, (c) => count(c, 'workspace_settings'))).toBe(0);
    await asApi('ws_default', async (c) => {
      const own = await c.query('SELECT value FROM workspace_settings');
      expect(own.rows).toEqual([{ value: 1 }]);
      const update = await c.query(
        "UPDATE workspace_settings SET value = '3' WHERE workspace_id = 'ws_other'",
      );
      expect(update.rowCount).toBe(0);
      await expectRlsDenied(
        c.query(
          `INSERT INTO workspace_settings (workspace_id, key, value, version, changed_by)
         VALUES ('ws_other', 'api_key', '3', 1, 'admin')`,
        ),
      );
    });
  });

  it("REQ-460: in one workspace, the api sees only its own connections and can't add a version to another's", async () => {
    await asApi('ws_default', async (c) => {
      const own = await c.query<{ workspace_id: string }>(
        'SELECT workspace_id FROM connection_versions',
      );
      expect(own.rows).toEqual([{ workspace_id: 'ws_default' }]);
      const moved = await c.query(
        "UPDATE connections SET status = 'disabled' WHERE workspace_id = 'ws_other'",
      );
      expect(moved.rowCount).toBe(0);
      await expectRlsDenied(
        c.query(
          `INSERT INTO connection_versions (workspace_id, name, version, type, config, allowed_origins, secrets_from)
           VALUES ('ws_other', 'CRM', 2, 'bearer', '{}', ARRAY['https://evil.example:443'], 1)`,
        ),
      );
    });
  });

  it("REQ-219: in one workspace, the api can't read, change or write another's rows", async () => {
    await asApi('ws_default', async (c) => {
      const runs = await c.query<{ id: string }>('SELECT id FROM runs ORDER BY id');
      expect(runs.rows.map((r) => r.id)).toEqual([homeRun]);
      const apr = await c.query<{ id: string }>('SELECT id FROM approvals');
      expect(apr.rows.map((r) => r.id)).toEqual(['apr_home']);
      // Another workspace's members and grants are invisible, so its roles can't be read.
      const members = await c.query<{ user_id: string }>(
        'SELECT user_id FROM workspace_memberships',
      );
      expect(members.rows.map((r) => r.user_id)).toEqual(['usr_rls_home']);
      const grants = await c.query<{ user_id: string }>('SELECT user_id FROM workflow_grants');
      expect(grants.rows.map((r) => r.user_id)).toEqual(['usr_rls_home']);
      // Another workspace's audit trail and seals are invisible too (REQ-215).
      const audit = await c.query<{ ws: string }>('SELECT workspace_id AS ws FROM audit_events');
      expect(audit.rows.map((r) => r.ws)).toEqual(['ws_default']);
      const seals = await c.query<{ ws: string }>('SELECT workspace_id AS ws FROM audit_seals');
      expect(seals.rows.map((r) => r.ws)).toEqual(['ws_default']);
      // Another workspace's secrets and data key are invisible and can't be revoked or replaced.
      const secrets = await c.query<{ workspace_id: string }>('SELECT workspace_id FROM secrets');
      expect(secrets.rows.map((r) => r.workspace_id)).toEqual(['ws_default']);
      const revokeOther = await c.query(
        `UPDATE secrets SET status = 'revoked', revoked_at = now() WHERE workspace_id = 'ws_other'`,
      );
      expect(revokeOther.rowCount).toBe(0);
      const swapKey = await c.query(
        `UPDATE workspace_keys SET wrapped_key = '\\x01' WHERE workspace_id = 'ws_other'`,
      );
      expect(swapKey.rowCount).toBe(0);
      const decide = await c.query(
        `UPDATE approvals SET status = 'approved', decided_by = 'x', decided_at = now()
         WHERE id = 'apr_other'`,
      );
      expect(decide.rowCount).toBe(0);
      const steal = await c.query(
        `UPDATE workflows SET name = 'stolen' WHERE id = $1 RETURNING id`,
        [otherWf],
      );
      expect(steal.rowCount).toBe(0);
      // Its own workspace's rows it may write.
      const own = await c.query(`UPDATE workflows SET name = 'mine' WHERE id = $1`, [freeWf]);
      expect(own.rowCount).toBe(1);
    });
    // A row may not be written into, or moved to, another workspace.
    await expectRlsDenied(
      asApi('ws_default', (c) =>
        c.query(
          `INSERT INTO workflows (id, name, status, definition, workspace_id)
           VALUES ('wf_rls_other', 'x', 'draft', $1, 'ws_other')`,
          [definition],
        ),
      ),
    );
    await expectRlsDenied(
      asApi('ws_default', (c) =>
        c.query(`UPDATE workflows SET workspace_id = 'ws_other' WHERE id = $1`, [freeWf]),
      ),
    );
    await expect(
      asApi('ws_default', (c) =>
        c.query(`UPDATE api_keys SET workspace_id = 'ws_default' WHERE id = $1`, [keyId]),
      ),
    ).resolves.toMatchObject({ rowCount: 0 });
    const still = await db.pool.query(`SELECT status FROM approvals WHERE id = 'apr_other'`);
    expect(still.rows[0]).toEqual({ status: 'pending' });
  });

  it('REQ-330: the api login runs every presence and lock write under its column grants, and no other column', async () => {
    const wf = await insertWorkflow(db.pool);
    const pool = createPool(
      {
        connectionString: urlAs(API_LOGIN),
        max: 1,
        applicationName: 'relay-api:test',
        statementTimeoutMs: 5_000,
        idleInTransactionTimeoutMs: 15_000,
      },
      { onIdleClientError: () => undefined },
    );
    try {
      const uow = createUnitOfWork(createDb(pool), createRepositories, {
        workspaceId: 'ws_default',
      });
      const ana = { principal: 'user:ana', label: 'ana' };
      const bo = { principal: 'user:bo', label: 'bo' };
      const after = await uow.transaction(async (r) => {
        await r.builderPresence.touch(wf, ana, false);
        await r.builderPresence.touch(wf, ana, true);
        await r.builderPresence.claim(wf, ana, 30, false);
        await r.builderPresence.claim(wf, ana, 30, false);
        const took = await r.builderPresence.claim(wf, bo, 30, true);
        const told = await r.builderPresence.acknowledge(wf, ana.principal);
        return { ok: true, holder: took.holder, takenFrom: took.takenFrom, told };
      });
      expect(after).toEqual({ ok: true, holder: 'user:bo', takenFrom: 'user:ana', told: true });
      await asApi('ws_default', async (c) => {
        await expect(
          c.query(`UPDATE builder_presence SET workflow_id = $1 WHERE workflow_id = $1`, [wf]),
        ).rejects.toThrow(/permission denied/);
      });
      await asApi('ws_default', async (c) => {
        await expect(
          c.query(`UPDATE builder_locks SET workspace_id = 'ws_other' WHERE workflow_id = $1`, [
            wf,
          ]),
        ).rejects.toThrow(/permission denied/);
      });
    } finally {
      await pool.end();
      await db.pool.query('DELETE FROM builder_locks WHERE workflow_id = $1', [wf]);
      await db.pool.query('DELETE FROM builder_presence WHERE workflow_id = $1', [wf]);
    }
  });

  it('REQ-219: a repository that forgets its workspace filter still sees only its workspace', async () => {
    const pool = createPool(
      {
        connectionString: urlAs(API_LOGIN),
        max: 1,
        applicationName: 'relay-api:test',
        statementTimeoutMs: 5_000,
        idleInTransactionTimeoutMs: 15_000,
      },
      { onIdleClientError: () => undefined },
    );
    try {
      const kdb = createDb(pool);
      // No scope: the repositories add no workspace filter, as a bug might.
      const scoped = createUnitOfWork(kdb, createRepositories, { workspaceId: 'ws_default' });
      const seen = await scoped.transaction(async (r) => ({
        ok: true,
        other: await r.approvals.findRunId('apr_other'),
        home: await r.approvals.findRunId('apr_home'),
      }));
      expect(seen).toEqual({ ok: true, other: null, home: homeRun });
      // The setting ends with the transaction, so the next one on the same connection has none.
      const bare = createUnitOfWork(kdb, createRepositories);
      const after = await bare.transaction(async (r) => ({
        ok: true,
        home: await r.approvals.findRunId('apr_home'),
      }));
      expect(after).toEqual({ ok: true, home: null });
      const leaked = await pool.query<{ v: string | null }>(
        'SELECT current_setting($1, true) AS v',
        [WORKSPACE_SETTING],
      );
      expect(leaked.rows[0]?.v ?? '').toBe('');
      // The api's gauge reads in its own scoped transaction, so it counts its workspace's gates.
      expect(await pendingApprovalCount(kdb)).toBe(1);
    } finally {
      await pool.end();
    }
  });

  it('REQ-219: the worker and purge are not held to a workspace', async () => {
    for (const role of ['relay_worker', 'relay_purge']) {
      const client = await db.pool.connect();
      try {
        await client.query('BEGIN');
        await client.query(`SET LOCAL ROLE ${role}`);
        const res = await client.query<{ n: number }>(
          `SELECT count(*)::int AS n FROM runs WHERE id = ANY($1)`,
          [[homeRun, otherRun]],
        );
        expect(res.rows[0]?.n, role).toBe(2);
        const write =
          role === 'relay_worker'
            ? await client.query(`UPDATE jobs SET run_at = run_at WHERE run_id = ANY($1)`, [
                [homeRun, otherRun],
              ])
            : await client.query(`DELETE FROM runs WHERE id = ANY($1)`, [[homeRun, otherRun]]);
        expect(write.rowCount, role).toBe(2);
      } finally {
        await client.query('ROLLBACK');
        client.release();
      }
    }
  });

  it("REQ-460: the worker reads every workspace's connections to resolve a pinned version, and writes neither table", async () => {
    const client = await db.pool.connect();
    try {
      await client.query('BEGIN');
      await client.query('SET LOCAL ROLE relay_worker');
      const read = await client.query<{ n: number }>(
        'SELECT count(*)::int AS n FROM connection_versions v JOIN connections c USING (workspace_id, name)',
      );
      expect(read.rows[0]?.n).toBe(2);
      await expect(
        client.query("UPDATE connections SET status = 'disabled'"),
      ).rejects.toMatchObject({ code: '42501' });
    } finally {
      await client.query('ROLLBACK');
      client.release();
    }
  });

  it('REQ-219: key lookup and use stamping work before the workspace is known, and only for the api', async () => {
    const pool = createPool(
      {
        connectionString: urlAs(API_LOGIN),
        max: 1,
        applicationName: 'relay-api:test',
        statementTimeoutMs: 5_000,
        idleInTransactionTimeoutMs: 15_000,
      },
      { onIdleClientError: () => undefined },
    );
    try {
      // A caller's temporary table can't stand in for api_keys inside the owner's functions.
      await pool.query('CREATE TEMP TABLE api_keys (LIKE pg_catalog.pg_class)');
      const keys = createApiKeyRepository(createDb(pool), DEFAULT_SCOPE);
      expect((await keys.findUsable(keyHash))?.workspaceId).toBe('ws_other');
      expect(await keys.touch(keyId, 60)).toBe(true);
      expect(await keys.touch(keyId, 60)).toBe(false);
    } finally {
      // The backend drops a session's temp tables after the socket closes, so pool.end() can
      // return first and the DROP ROLE in afterAll then fails with 2BP01. Drop it in-session.
      await pool.query('DROP TABLE IF EXISTS pg_temp.api_keys');
      await pool.end();
    }
    // Everything else on api_keys is still held to the workspace.
    expect(await asApi(null, (c) => count(c, 'api_keys'))).toBe(0);
    expect(await asApi('ws_other', (c) => count(c, 'api_keys'))).toBe(1);
    for (const fn of ['relay_api_key_lookup($1::bytea)', `relay_api_key_touch('k', 1.5)`]) {
      const client = await db.pool.connect();
      try {
        await client.query('BEGIN');
        await client.query('SET LOCAL ROLE relay_worker');
        await expect(
          client.query(`SELECT * FROM ${fn}`, fn.includes('$1') ? [keyHash] : []),
        ).rejects.toMatchObject({ code: '42501' });
      } finally {
        await client.query('ROLLBACK');
        client.release();
      }
    }
  });
});

it('REQ-598: the API database role deletes only rollups past the kept window', async () => {
  await asApi('ws_default', async (c) => {
    await c.query(
      `INSERT INTO ai_spend_daily (workspace_id, day, subject_kind, subject, cost_micros, runs,
         calls, tokens, later_calls, fallback_calls, top_model)
       SELECT 'ws_default', (now() AT TIME ZONE 'UTC')::date - d, 'workflow', 'wf_keep', 9, 1, 1, 1, 0, 0, 'm'
       FROM unnest(ARRAY[0, 35, 36]) AS d`,
    );
    const gone = await c.query<{ day: string }>(
      `DELETE FROM ai_spend_daily WHERE subject = 'wf_keep'
       RETURNING ((now() AT TIME ZONE 'UTC')::date - day)::text AS day`,
    );
    // Only the day older than 35 days goes; today's and the 35th day's rows stay.
    expect(gone.rows).toEqual([{ day: '36' }]);
  });
});

it('REQ-376: the API database role deletes only drift rollups past the kept window', async () => {
  await asApi('ws_default', async (c) => {
    await c.query(
      `INSERT INTO ai_health_daily (workspace_id, day, workflow_id, node_id, steps, troubled)
       SELECT 'ws_default', (now() AT TIME ZONE 'UTC')::date - d, 'wf_keep', 'pick', 1, 0
       FROM unnest(ARRAY[0, 14, 15]) AS d`,
    );
    const gone = await c.query<{ day: string }>(
      `DELETE FROM ai_health_daily WHERE workflow_id = 'wf_keep'
       RETURNING ((now() AT TIME ZONE 'UTC')::date - day)::text AS day`,
    );
    // Only the day older than 14 days goes; today's and the 14th day's rows stay.
    expect(gone.rows).toEqual([{ day: '15' }]);
  });
});

it('REQ-376: the API database role deletes only enum rollups past the kept window', async () => {
  await asApi('ws_default', async (c) => {
    await c.query(
      `INSERT INTO ai_enum_daily (workspace_id, day, workflow_id, node_id, field, value, count)
       SELECT 'ws_default', (now() AT TIME ZONE 'UTC')::date - d, 'wf_keep', 'pick', 'queue', '"a"', 1
       FROM unnest(ARRAY[0, 14, 15]) AS d`,
    );
    const gone = await c.query<{ day: string }>(
      `DELETE FROM ai_enum_daily WHERE workflow_id = 'wf_keep'
       RETURNING ((now() AT TIME ZONE 'UTC')::date - day)::text AS day`,
    );
    expect(gone.rows).toEqual([{ day: '15' }]);
  });
});

it('REQ-435: the API database role cannot mutate members or read invites in another workspace', async () => {
  await asApi('ws_default', async (c) => {
    expect((await c.query('SELECT id FROM workspace_invites')).rows).toEqual([]);
    expect(
      (
        await c.query(
          `UPDATE workspace_memberships SET role = 'admin' WHERE workspace_id = 'ws_other'`,
        )
      ).rowCount,
    ).toBe(0);
    expect(
      (await c.query(`DELETE FROM workspace_memberships WHERE workspace_id = 'ws_other'`)).rowCount,
    ).toBe(0);
    expect(
      (await c.query(`DELETE FROM workspace_invites WHERE workspace_id = 'ws_other'`)).rowCount,
    ).toBe(0);
  });
});
