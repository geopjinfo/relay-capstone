import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { insertQueuedRun, insertWorkflow } from '../../../../../test/harness/builders.js';
import { createTestDatabase, type TestDatabase } from '../../../../../test/harness/test-db.js';

let db: TestDatabase;

beforeAll(async () => {
  db = await createTestDatabase();
});
afterAll(async () => {
  await db.drop();
});

const ROLES = ['relay_api', 'relay_worker', 'relay_purge'] as const;
type Role = (typeof ROLES)[number];

/** Runs `fn` as `role` in a transaction that is always rolled back. */
async function as(role: Role, fn: (client: pg.PoolClient) => Promise<unknown>): Promise<void> {
  const client = await db.pool.connect();
  try {
    await client.query('BEGIN');
    await client.query(`SET LOCAL ROLE ${role}`);
    // The worker names the run's workspace on every transaction (REQ-714); these rows are in ws_default.
    if (role === 'relay_worker') {
      await client.query(`SELECT set_config('relay.workspace_id', 'ws_default', true)`);
    }
    await fn(client);
  } finally {
    await client.query('ROLLBACK');
    client.release();
  }
}

async function denied(role: Role, sql: string, params: unknown[] = []): Promise<string> {
  try {
    await as(role, (c) => c.query(sql, params));
  } catch (err) {
    expect(err).toMatchObject({ code: '42501' });
    return err instanceof Error ? err.message : '';
  }
  throw new Error(`${role} was allowed: ${sql}`);
}

async function allowed(role: Role, sql: string, params: unknown[] = []): Promise<void> {
  await as(role, (c) => c.query(sql, params));
}

async function gateStep(): Promise<string> {
  const wf = await insertWorkflow(db.pool);
  const runId = await insertQueuedRun(db.pool, { workflowId: wf });
  await db.pool.query(
    `INSERT INTO steps (run_id, step_seq, node_id, node_type, status)
     VALUES ($1, 1, 'gate', 'approval', 'waiting')`,
    [runId],
  );
  return runId;
}

const INSERT_APPROVAL = `INSERT INTO approvals (id, run_id, node_id, step_seq, message, status, decided_by, decided_at)
  VALUES ($1, $2, 'gate', 1, 'm', $3, $4, $5) RETURNING id`;

// Every table the runtime roles may touch, and exactly how. A new table fails this until its
// migration grants what it needs, so nothing is reachable by accident.
const EXPECTED: Record<Role, Record<string, string[]>> = {
  relay_api: {
    // Verify, reset and invite tokens (REQ-721): spending is a column grant (checked below);
    // the sweep deletes long-expired rows.
    account_tokens: ['DELETE', 'INSERT', 'SELECT'],
    // Queues account email (REQ-728); reads only a row's state, a column grant (checked below).
    email_outbox: ['INSERT'],
    // Prices are read only (REQ-281): the owner writes them. Workers book runs' calls; the api
    // inserts only a live simulation's calls, a policy keeping it to those rows (REQ-338).
    ai_cost_ledger: ['INSERT', 'SELECT'],
    // Books the NL compiler's and uploads' calls on the operator's key in multi mode (REQ-754).
    ai_operator_usage: ['INSERT'],
    ai_prices: ['SELECT'],
    // Read so a live simulation's budget check counts the holds of steps running now (REQ-338).
    ai_budget_holds: ['SELECT'],
    // Admins set and remove budgets; changing one is a column grant (checked below; REQ-417).
    ai_budgets: ['DELETE', 'INSERT', 'SELECT'],
    // The anomaly sweep records flags; acknowledging is a column grant (checked below; REQ-598).
    ai_spend_anomalies: ['INSERT', 'SELECT'],
    // The weekly insight check stores a digest once; none is changed or deleted (REQ-599).
    ai_insight_digests: ['INSERT', 'SELECT'],
    // Rollups are written once and deleted past the window; marking a day judged is a column
    // grant (checked below; REQ-598).
    ai_spend_anomaly_days: ['INSERT', 'SELECT'],
    ai_spend_daily: ['DELETE', 'INSERT', 'SELECT'],
    // The drift sweep records flags and marks judged days; nothing changes or deletes one (REQ-376).
    ai_health_drifts: ['INSERT', 'SELECT'],
    ai_health_drift_days: ['INSERT', 'SELECT'],
    ai_health_daily: ['DELETE', 'INSERT', 'SELECT'],
    ai_health_daily_days: ['INSERT', 'SELECT'],
    ai_enum_daily: ['DELETE', 'INSERT', 'SELECT'],
    ai_enum_daily_days: ['INSERT', 'SELECT'],
    ai_enum_drifts: ['INSERT', 'SELECT'],
    // A workspace's run key (REQ-416): minted and replaced through column grants, never deleted.
    ai_run_keys: ['INSERT', 'SELECT'],
    api_keys: ['INSERT', 'SELECT', 'UPDATE'],
    // Append-only versions and votes (REQ-287): nothing changes or deletes a row.
    approval_policies: ['INSERT', 'SELECT'],
    approval_votes: ['INSERT', 'SELECT'],
    approval_answers: ['INSERT', 'SELECT'],
    approval_notices: ['INSERT', 'SELECT'],
    // A receipt is never changed or removed by the api (REQ-383).
    approval_receipts: ['INSERT', 'SELECT'],
    // Append-only suite versions (REQ-283): nothing changes or deletes a version.
    eval_suites: ['INSERT', 'SELECT'],
    // Runs are queued and cancelled (a column grant, checked below); results are the worker's (REQ-283).
    eval_runs: ['SELECT'],
    eval_results: ['SELECT'],
    // A suite's one cron schedule (REQ-500): saved and paused (column grants, checked below)
    // and removed.
    eval_schedules: ['DELETE', 'SELECT'],
    // Bases, documents and chunks are added and removed whole, never rewritten (REQ-475).
    knowledge_bases: ['DELETE', 'INSERT', 'SELECT'],
    kb_documents: ['DELETE', 'INSERT', 'SELECT'],
    kb_chunks: ['DELETE', 'INSERT', 'SELECT'],
    approvals: ['SELECT', 'UPDATE'],
    // Append-only (REQ-215): INSERT is a column grant (checked below); nothing changes a row.
    audit_events: ['SELECT'],
    audit_seals: ['SELECT'],
    // Bulk cancel and re-run (REQ-232): an action and its frozen runs are created, worked and
    // stopped; never deleted.
    // Builder presence and its soft lock (REQ-330): heartbeats upsert, leaving deletes.
    builder_locks: ['DELETE', 'INSERT', 'SELECT'],
    builder_presence: ['DELETE', 'INSERT', 'SELECT'],
    bulk_action_runs: ['INSERT', 'SELECT', 'UPDATE'],
    bulk_actions: ['INSERT', 'SELECT', 'UPDATE'],
    // Connections (REQ-460): versions are added, never rewritten; the connection row moves only
    // through column grants (checked below).
    connection_versions: ['INSERT', 'SELECT'],
    connections: ['INSERT', 'SELECT'],
    // Consent and disconnect write the grant (REQ-466 part two); nothing deletes one.
    connection_grants: ['INSERT', 'SELECT'],
    // Integrations (REQ-493): versions, defs and operations are added, never rewritten.
    integration_defs: ['INSERT', 'SELECT'],
    // An integration's mark (REQ-511) is replaced and removed whole.
    integration_marks: ['DELETE', 'INSERT', 'SELECT'],
    integration_operations: ['INSERT', 'SELECT'],
    integration_versions: ['INSERT', 'SELECT'],
    integrations: ['INSERT', 'SELECT'],
    jobs: ['INSERT', 'SELECT', 'UPDATE'],
    // Login attempts per account (REQ-216); the sweep deletes rows whose window is long over.
    login_throttle: ['DELETE', 'INSERT', 'SELECT', 'UPDATE'],
    org_memberships: ['SELECT'],
    organizations: ['SELECT'],
    // UPDATE only on role and created_by, a column grant (checked below; REQ-451).
    project_grants: ['DELETE', 'INSERT', 'SELECT'],
    projects: ['DELETE', 'SELECT'],
    // Append-only prompt versions (REQ-282); workers never read them.
    prompts: ['INSERT', 'SELECT'],
    // Request limits (REQ-260); the sweep deletes buckets whose window is long over.
    rate_limit_buckets: ['DELETE', 'INSERT', 'SELECT', 'UPDATE'],
    // Append-only node retry policy versions (REQ-584), like approval policies.
    retry_policies: ['INSERT', 'SELECT'],
    // The change feed's stored positions (REQ-235); run_events itself only through functions.
    run_event_cursors: ['INSERT', 'SELECT', 'UPDATE'],
    run_recoveries: ['INSERT', 'SELECT'],
    runs: ['INSERT', 'SELECT', 'UPDATE'],
    // Sample capture sessions (REQ-336): opened, spent and swept; spending is a column grant.
    sample_captures: ['DELETE', 'INSERT', 'SELECT'],
    // Accepted security risks (REQ-602): revoking is a column grant (checked below).
    security_acceptances: ['INSERT', 'SELECT'],
    // Support-access grants (REQ-781): granting and revoking are column grants; nothing deletes one.
    support_grants: ['SELECT'],
    // Draft reviews (REQ-591): deciding is a column grant (checked below); never deleted.
    workflow_reviews: ['INSERT', 'SELECT'],
    // Review comments (REQ-591 part two): only added, never edited or deleted.
    workflow_review_comments: ['INSERT', 'SELECT'],
    // Intake holds (REQ-385): placed and released, never updated.
    workflow_intake_holds: ['DELETE', 'INSERT', 'SELECT'],
    // Publish upserts the schedule, the scheduler claims and advances it, and publishing another
    // trigger type removes it (REQ-233).
    schedules: ['DELETE', 'INSERT', 'SELECT', 'UPDATE'],
    // Slack links and one-time codes (REQ-461): links and codes are added and removed; UPDATE
    // is a column grant (moving a link, replacing or spending a code).
    slack_link_codes: ['DELETE', 'INSERT', 'SELECT'],
    slack_user_links: ['DELETE', 'INSERT', 'SELECT'],
    // Where the Teams bot is installed (REQ-462): recorded and updated from install activities,
    // never deleted; UPDATE is a column grant that leaves the key and tenant alone.
    teams_conversations: ['INSERT', 'SELECT'],
    // Teams links and one-time codes (REQ-462), as Slack's.
    teams_link_codes: ['DELETE', 'INSERT', 'SELECT'],
    teams_user_links: ['DELETE', 'INSERT', 'SELECT'],
    // What each person accepted and when (REQ-727): only added, never changed.
    terms_acceptances: ['INSERT', 'SELECT'],
    // Hosted-trial visitors are minted and swept; their run links are only added (REQ-486).
    demo_visitors: ['DELETE', 'INSERT', 'SELECT'],
    demo_runs: ['INSERT', 'SELECT'],
    // Secrets are written and revoked, never deleted or rewritten (REQ-223): UPDATE only on
    // status and revoked_at, a column grant (checked below).
    secrets: ['INSERT', 'SELECT'],
    // Logout and revoke delete the row (REQ-211); with the two throttle tables and schedules,
    // the api's only deletes.
    sessions: ['DELETE', 'INSERT', 'SELECT'],
    steps: ['SELECT', 'UPDATE'],
    // A key is claimed, and re-pointed once its replay window has passed; never deleted (REQ-229).
    trigger_idempotency_keys: ['INSERT', 'SELECT', 'UPDATE'],
    // UPDATE only on totp_last_step and updated_at, a column grant (checked below); TOTP is
    // turned on and off through owner's functions (REQ-725).
    user_credentials: ['SELECT'],
    // A TOTP set-up waiting for its first code (REQ-725): replaced, confirmed or dropped.
    totp_enrolments: ['DELETE', 'INSERT', 'SELECT', 'UPDATE'],
    // The first OIDC sign-in links the account (REQ-211); a link is never changed or removed.
    user_identities: ['INSERT', 'SELECT'],
    users: ['SELECT'],
    // Event delivery and cancel settle waitpoints (REQ-284); the worker opens them.
    waitpoints: ['SELECT', 'UPDATE'],
    // Endpoints and their deliveries (REQ-237): the api manages both and derives deliveries.
    webhook_deliveries: ['DELETE', 'INSERT', 'SELECT', 'UPDATE'],
    webhook_endpoints: ['DELETE', 'INSERT', 'SELECT', 'UPDATE'],
    // Roles are read on every signed-in request (REQ-213); only the owner changes them.
    workflow_grants: ['SELECT'],
    // A version is inserted at publish and read at trigger; never changed or removed (REQ-220).
    workflow_versions: ['INSERT', 'SELECT'],
    // Builder metadata (REQ-313): written as the editor saves, never deleted by the api.
    workflow_ui: ['INSERT', 'SELECT', 'UPDATE'],
    // The builder's autosave (REQ-314): commit and discard delete it.
    workflow_builder_drafts: ['DELETE', 'INSERT', 'SELECT', 'UPDATE'],
    // Builder samples and pins (REQ-334): test data the editor adds, edits and deletes.
    workflow_samples: ['DELETE', 'INSERT', 'SELECT', 'UPDATE'],
    // Review comments (REQ-331): written once; resolving is a column grant.
    workflow_comments: ['INSERT', 'SELECT'],
    workspace_templates: ['DELETE', 'INSERT', 'SELECT'],
    workflow_test_cases: ['DELETE', 'INSERT', 'SELECT', 'UPDATE'],
    workflow_examples: ['INSERT', 'SELECT'],
    // Git links (REQ-504): a CLI deploy sets one, detaching removes it.
    workflow_git_sources: ['DELETE', 'INSERT', 'SELECT', 'UPDATE'],
    // Tenant secret bindings (REQ-384): a tenant's map is replaced by delete and insert.
    workflow_secret_bindings: ['DELETE', 'INSERT', 'SELECT'],
    workflows: ['INSERT', 'SELECT', 'UPDATE'],
    // A key is rewrapped through a column grant (checked below); shredding is the owner's (REQ-763).
    workspace_keys: ['INSERT', 'SELECT'],
    workspace_invites: ['DELETE', 'INSERT', 'SELECT', 'UPDATE'],
    workspace_memberships: ['DELETE', 'INSERT', 'SELECT'],
    // Run retention per workspace (REQ-267): set by admins, never deleted.
    workspace_retention: ['INSERT', 'SELECT', 'UPDATE'],
    workspace_settings: ['INSERT', 'SELECT', 'UPDATE'],
    // Org-level settings (REQ-450): cleared with a JSON null, never deleted.
    org_settings: ['INSERT', 'SELECT', 'UPDATE'],
    // Plans (REQ-750): read only; the operator and billing change them.
    org_plans: ['SELECT'],
    // Daily usage (REQ-751): only relay_usage_rollup writes it.
    org_usage_daily: ['SELECT'],
    // Billing state (REQ-771): only relay_billing_apply writes it.
    org_billing: ['SELECT'],
    // Suspensions (REQ-780): read at trigger time; only relay_operator_suspend writes them.
    org_suspensions: ['SELECT'],
    workspaces: ['SELECT'],
  },
  relay_worker: {
    // Drains account email (REQ-728): claiming and settling are column grants (checked below);
    // deleting old settled rows is retention.
    email_outbox: ['DELETE', 'SELECT'],
    // Appends a row per model call in the result checkpoint (REQ-281); never changes one.
    ai_cost_ledger: ['INSERT', 'SELECT'],
    // Books eval cases' and retrieve queries' calls on the operator's key (REQ-754).
    ai_operator_usage: ['INSERT'],
    ai_prices: ['SELECT'],
    // Read to hold spend against them (REQ-417).
    ai_budgets: ['SELECT'],
    // Holds an AI attempt's most it can cost and drops the hold when it commits (REQ-417).
    ai_budget_holds: ['DELETE', 'INSERT', 'SELECT', 'UPDATE'],
    // Reads the suite version it runs, leases runs (a column grant) and stores each result once (REQ-283).
    eval_suites: ['SELECT'],
    eval_runs: ['SELECT'],
    eval_results: ['INSERT', 'SELECT'],
    // Fires due schedules (REQ-500): moves a schedule on (a column grant) and queues its run.
    eval_schedules: ['SELECT'],
    // Searches its run's knowledge base (REQ-475).
    knowledge_bases: ['SELECT'],
    kb_documents: ['SELECT'],
    kb_chunks: ['SELECT'],
    // Read only, to call the workspace's routes with its run key (REQ-416).
    ai_run_keys: ['SELECT'],
    approvals: ['INSERT', 'SELECT'],
    // The sealer reads every workspace's events and appends seals (REQ-215).
    audit_events: ['SELECT'],
    audit_seals: ['INSERT', 'SELECT'],
    // Read only, to resolve a pinned connection version at step time (REQ-460).
    connection_versions: ['SELECT'],
    connections: ['SELECT'],
    // The OAuth2 token cache (REQ-466): a token and its refresh lease are column grants.
    connection_tokens: ['INSERT', 'SELECT'],
    // OAuth2 consents (REQ-466 part two): refreshing and revoking are column grants.
    connection_grants: ['SELECT'],
    jobs: ['SELECT', 'UPDATE'],
    // The fair claim's last-served time per org (REQ-742); served_at is a column grant.
    org_claim_marks: ['SELECT'],
    // Read in the result checkpoint of a failed attempt (REQ-584).
    retry_policies: ['SELECT'],
    runs: ['SELECT', 'UPDATE'],
    // Read only, to resolve a pinned secret version at step time (REQ-223).
    secrets: ['SELECT'],
    steps: ['INSERT', 'SELECT', 'UPDATE'],
    // The keyed claim counts and sweeps throttle windows (REQ-266); UPDATE is on starts only.
    throttle_buckets: ['DELETE', 'INSERT', 'SELECT'],
    // Opens a wait_event's waitpoint (REQ-284); settling it is a column grant (checked below).
    waitpoints: ['INSERT', 'SELECT'],
    // The sender reads both and deletes finished deliveries past retention; its outcome and
    // auto-disable writes are column grants (REQ-237).
    webhook_deliveries: ['DELETE', 'SELECT'],
    webhook_endpoints: ['SELECT'],
    // Its own presence row for the rolling-deploy guard (REQ-223b): written while it runs,
    // deleted on a clean stop. The api reads it only through relay_workers_lacking().
    worker_presence: ['DELETE', 'INSERT', 'SELECT', 'UPDATE'],
    workflows: ['SELECT'],
    workspace_keys: ['SELECT'],
  },
  relay_purge: {
    approvals: ['DELETE', 'SELECT'],
    jobs: ['DELETE', 'SELECT'],
    runs: ['DELETE', 'SELECT'],
    steps: ['DELETE', 'SELECT'],
    waitpoints: ['DELETE', 'SELECT'],
    webhook_deliveries: ['DELETE', 'SELECT'],
  },
};

describe('database roles', () => {
  it('REQ-218, REQ-267: only the purge role may run the retention functions, which lock and read for it', async () => {
    const res = await db.pool.query<{ role: string; fn: string; ok: boolean }>(
      `SELECT r AS role, f AS fn, has_function_privilege(r, f, 'EXECUTE') AS ok
       FROM unnest($1::text[]) r,
            unnest(ARRAY['relay_purge_lock(text, text[])', 'relay_runs_with_pending_events(text, text[])']) f
       ORDER BY 1, 2`,
      [[...ROLES]],
    );
    for (const row of res.rows)
      expect(row.ok, `${row.role} ${row.fn}`).toBe(row.role === 'relay_purge');
  });

  it('REQ-726, REQ-722: only the api role may run the account functions, definer functions with a pinned path', async () => {
    for (const fn of [
      'relay_set_password(text, text, text)',
      'relay_user_sole_owner_orgs(text)',
      'relay_unlink_identity(text, text)',
      'relay_delete_account(text)',
      'relay_sign_up(text, text, text, text, text, text, text, text)',
      'relay_sign_up_with_provider(text, text, text, text, text, text, text, text, text)',
    ]) {
      const res = await db.pool.query<{ role: string; ok: boolean }>(
        `SELECT r AS role, has_function_privilege(r, $2, 'EXECUTE') AS ok
         FROM unnest($1::text[]) r ORDER BY 1`,
        [[...ROLES, 'public'], fn],
      );
      for (const row of res.rows)
        expect(row.ok, `${row.role} ${fn}`).toBe(row.role === 'relay_api');
      const def = await db.pool.query<{ definer: boolean; config: string[] | null }>(
        `SELECT prosecdef AS definer, proconfig AS config FROM pg_proc WHERE oid = $1::regprocedure`,
        [fn],
      );
      expect(def.rows[0]?.definer, fn).toBe(true);
      expect(
        def.rows[0]?.config?.some((c) => c.startsWith('search_path=pg_catalog')),
        fn,
      ).toBe(true);
    }
  });

  it('REQ-725: only the api role may run the TOTP functions, definer functions with a pinned path', async () => {
    for (const fn of [
      'relay_totp_enable(text, bytea, bytea, text, bigint)',
      'relay_totp_disable(text, bytea, bytea, text, bigint)',
      'relay_user_in_shared_org(text)',
    ]) {
      const res = await db.pool.query<{ role: string; ok: boolean }>(
        `SELECT r AS role, has_function_privilege(r, $2, 'EXECUTE') AS ok
         FROM unnest($1::text[]) r ORDER BY 1`,
        [[...ROLES, 'public'], fn],
      );
      for (const row of res.rows)
        expect(row.ok, `${row.role} ${fn}`).toBe(row.role === 'relay_api');
      const def = await db.pool.query<{ definer: boolean; config: string[] | null }>(
        `SELECT prosecdef AS definer, proconfig AS config FROM pg_proc WHERE oid = $1::regprocedure`,
        [fn],
      );
      expect(def.rows[0]?.definer, fn).toBe(true);
      expect(
        def.rows[0]?.config?.some((c) => c.startsWith('search_path=pg_catalog')),
        fn,
      ).toBe(true);
    }
  });

  it('REQ-752: only the api role may run the plan member and anchor workspace functions, definer functions with a pinned path', async () => {
    for (const fn of [
      'relay_plan_member_counted(text)',
      'relay_org_anchor_workspace(text, text)',
      'relay_plan_storage()',
    ]) {
      const res = await db.pool.query<{ role: string; ok: boolean }>(
        `SELECT r AS role, has_function_privilege(r, $2, 'EXECUTE') AS ok
         FROM unnest($1::text[]) r ORDER BY 1`,
        [[...ROLES, 'public'], fn],
      );
      for (const row of res.rows)
        expect(row.ok, `${row.role} ${fn}`).toBe(row.role === 'relay_api');
      const def = await db.pool.query<{ definer: boolean; config: string[] | null }>(
        `SELECT prosecdef AS definer, proconfig AS config FROM pg_proc WHERE oid = $1::regprocedure`,
        [fn],
      );
      expect(def.rows[0]?.definer, fn).toBe(true);
      expect(
        def.rows[0]?.config?.some((c) => c.startsWith('search_path=pg_catalog')),
        fn,
      ).toBe(true);
    }
  });

  it('REQ-755: only the api role may run relay_org_usage, a definer function with a pinned path', async () => {
    const fn = 'relay_org_usage(text, boolean, text)';
    const res = await db.pool.query<{ role: string; ok: boolean }>(
      `SELECT r AS role, has_function_privilege(r, $2, 'EXECUTE') AS ok
       FROM unnest($1::text[]) r ORDER BY 1`,
      [[...ROLES, 'public'], fn],
    );
    for (const row of res.rows) expect(row.ok, row.role).toBe(row.role === 'relay_api');
    const def = await db.pool.query<{ definer: boolean; config: string[] | null }>(
      `SELECT prosecdef AS definer, proconfig AS config FROM pg_proc WHERE oid = $1::regprocedure`,
      [fn],
    );
    expect(def.rows[0]?.definer).toBe(true);
    expect(def.rows[0]?.config?.some((c) => c.startsWith('search_path=pg_catalog'))).toBe(true);
  });

  it('REQ-752: only the worker role may run relay_plan_ai_spend, a definer function with a pinned path', async () => {
    const fn = 'relay_plan_ai_spend(text, text, integer, integer)';
    const res = await db.pool.query<{ role: string; ok: boolean }>(
      `SELECT r AS role, has_function_privilege(r, $2, 'EXECUTE') AS ok
       FROM unnest($1::text[]) r ORDER BY 1`,
      [[...ROLES, 'public'], fn],
    );
    for (const row of res.rows) expect(row.ok, row.role).toBe(row.role === 'relay_worker');
    const def = await db.pool.query<{ definer: boolean; config: string[] | null }>(
      `SELECT prosecdef AS definer, proconfig AS config FROM pg_proc WHERE oid = $1::regprocedure`,
      [fn],
    );
    expect(def.rows[0]?.definer).toBe(true);
    expect(def.rows[0]?.config?.some((c) => c.startsWith('search_path=pg_catalog'))).toBe(true);
  });

  it('REQ-744: only the worker role may run relay_org_running_caps, a definer function with a pinned path', async () => {
    const fn = 'relay_org_running_caps()';
    const res = await db.pool.query<{ role: string; ok: boolean }>(
      `SELECT r AS role, has_function_privilege(r, $2, 'EXECUTE') AS ok
       FROM unnest($1::text[]) r ORDER BY 1`,
      [[...ROLES, 'public'], fn],
    );
    for (const row of res.rows) expect(row.ok, row.role).toBe(row.role === 'relay_worker');
    const def = await db.pool.query<{ definer: boolean; config: string[] | null }>(
      `SELECT prosecdef AS definer, proconfig AS config FROM pg_proc WHERE oid = $1::regprocedure`,
      [fn],
    );
    expect(def.rows[0]?.definer).toBe(true);
    expect(def.rows[0]?.config?.some((c) => c.startsWith('search_path=pg_catalog'))).toBe(true);
  });

  it('REQ-385: only the api role may run relay_intake_holds_exist, a definer function with a pinned path', async () => {
    const res = await db.pool.query<{ role: string; ok: boolean }>(
      `SELECT r AS role, has_function_privilege(r, 'relay_intake_holds_exist()', 'EXECUTE') AS ok
       FROM unnest($1::text[]) r ORDER BY 1`,
      [[...ROLES]],
    );
    for (const row of res.rows) expect(row.ok, row.role).toBe(row.role === 'relay_api');
    const fn = await db.pool.query<{ definer: boolean; config: string[] | null }>(
      `SELECT prosecdef AS definer, proconfig AS config FROM pg_proc
        WHERE oid = 'relay_intake_holds_exist()'::regprocedure`,
    );
    expect(fn.rows[0]?.definer).toBe(true);
    expect(fn.rows[0]?.config?.some((c) => c.startsWith('search_path=pg_catalog'))).toBe(true);
  });

  it('REQ-719: only the api role may run relay_password_only_allowed, a definer function with a pinned path', async () => {
    const res = await db.pool.query<{ role: string; ok: boolean }>(
      `SELECT r AS role, has_function_privilege(r, 'relay_password_only_allowed(text)', 'EXECUTE') AS ok
       FROM unnest($1::text[]) r ORDER BY 1`,
      [[...ROLES]],
    );
    for (const row of res.rows) expect(row.ok, row.role).toBe(row.role === 'relay_api');
    const fn = await db.pool.query<{ definer: boolean; config: string[] | null }>(
      `SELECT prosecdef AS definer, proconfig AS config FROM pg_proc
        WHERE oid = 'relay_password_only_allowed(text)'::regprocedure`,
    );
    expect(fn.rows[0]?.definer).toBe(true);
    expect(fn.rows[0]?.config?.some((c) => c.startsWith('search_path=pg_catalog'))).toBe(true);
  });

  it('REQ-336: the api can spend a capture session but never change its token, owner or deadline', async () => {
    for (const sql of [
      `UPDATE sample_captures SET token_hash = '\\x00'`,
      `UPDATE sample_captures SET workflow_id = 'wf_other'`,
      `UPDATE sample_captures SET workspace_id = 'ws_other'`,
      `UPDATE sample_captures SET expires_at = now() + interval '1 day'`,
    ]) {
      await denied('relay_api', sql);
    }
  });

  it('REQ-331: the api can resolve a comment thread but never rewrite or delete a comment', async () => {
    for (const sql of [
      `UPDATE workflow_comments SET body = 'edited'`,
      `UPDATE workflow_comments SET author = 'user:someone'`,
      `UPDATE workflow_comments SET mention_user_ids = '{}'`,
      `UPDATE workflow_comments SET workspace_id = 'ws_other'`,
      `DELETE FROM workflow_comments`,
    ]) {
      await denied('relay_api', sql);
    }
  });

  it('REQ-461, REQ-462: the api can not rewrite which Slack account, Teams conversation or workspace a row is for', async () => {
    for (const sql of [
      `UPDATE slack_user_links SET slack_user_id = 'U9'`,
      `UPDATE slack_user_links SET workspace_id = 'ws_other'`,
      `UPDATE slack_link_codes SET slack_user_id = 'U9'`,
      `UPDATE slack_link_codes SET workspace_id = 'ws_other'`,
      `UPDATE teams_conversations SET conversation_id = 'x'`,
      `UPDATE teams_conversations SET tenant_id = '00000000-0000-0000-0000-000000000000'`,
      `UPDATE teams_conversations SET workspace_id = 'ws_other'`,
      `UPDATE teams_user_links SET aad_object_id = '00000000-0000-4000-8000-000000000009'`,
      `UPDATE teams_user_links SET workspace_id = 'ws_other'`,
      `UPDATE teams_link_codes SET aad_object_id = '00000000-0000-4000-8000-000000000009'`,
      `UPDATE teams_link_codes SET workspace_id = 'ws_other'`,
    ]) {
      await denied('relay_api', sql);
    }
  });

  it('REQ-218, REQ-283, REQ-461: each runtime role holds exactly its listed table privileges, and none is a login role', async () => {
    for (const role of ROLES) {
      const res = await db.pool.query<{ table_name: string; privilege_type: string }>(
        `SELECT table_name, privilege_type FROM information_schema.role_table_grants
         WHERE grantee = $1 AND table_schema = current_schema() ORDER BY 1, 2`,
        [role],
      );
      const got: Record<string, string[]> = {};
      for (const r of res.rows) (got[r.table_name] ??= []).push(r.privilege_type);
      expect(got, role).toEqual(EXPECTED[role]);
    }
    const cols = await db.pool.query<{
      table_name: string;
      column_name: string;
      privilege_type: string;
    }>(
      `SELECT table_name, column_name, privilege_type FROM information_schema.role_column_grants
       WHERE grantee = 'relay_api' AND table_schema = current_schema() AND privilege_type = 'UPDATE'
         AND table_name IN ('account_tokens', 'ai_budgets', 'ai_run_keys', 'ai_spend_anomalies', 'ai_spend_anomaly_days', 'builder_locks', 'builder_presence', 'connections', 'eval_runs', 'integration_marks', 'integrations', 'project_grants', 'secrets', 'security_acceptances', 'sessions', 'support_grants', 'user_credentials', 'users', 'workflow_reviews', 'workspace_keys', 'workspace_memberships')
       ORDER BY 1, 2`,
    );
    expect(cols.rows).toEqual([
      { table_name: 'account_tokens', column_name: 'used_at', privilege_type: 'UPDATE' },
      { table_name: 'ai_budgets', column_name: 'limit_micros', privilege_type: 'UPDATE' },
      { table_name: 'ai_budgets', column_name: 'updated_at', privilege_type: 'UPDATE' },
      { table_name: 'ai_budgets', column_name: 'updated_by', privilege_type: 'UPDATE' },
      { table_name: 'ai_run_keys', column_name: 'ciphertext', privilege_type: 'UPDATE' },
      { table_name: 'ai_run_keys', column_name: 'generation', privilege_type: 'UPDATE' },
      { table_name: 'ai_run_keys', column_name: 'key_id', privilege_type: 'UPDATE' },
      { table_name: 'ai_run_keys', column_name: 'lease_expires_at', privilege_type: 'UPDATE' },
      { table_name: 'ai_run_keys', column_name: 'lease_owner', privilege_type: 'UPDATE' },
      { table_name: 'ai_run_keys', column_name: 'minted_at', privilege_type: 'UPDATE' },
      {
        table_name: 'ai_spend_anomalies',
        column_name: 'acknowledged_at',
        privilege_type: 'UPDATE',
      },
      {
        table_name: 'ai_spend_anomalies',
        column_name: 'acknowledged_by',
        privilege_type: 'UPDATE',
      },
      { table_name: 'ai_spend_anomaly_days', column_name: 'flags', privilege_type: 'UPDATE' },
      { table_name: 'ai_spend_anomaly_days', column_name: 'judged_at', privilege_type: 'UPDATE' },
      { table_name: 'builder_locks', column_name: 'expires_at', privilege_type: 'UPDATE' },
      { table_name: 'builder_locks', column_name: 'holder', privilege_type: 'UPDATE' },
      { table_name: 'builder_locks', column_name: 'holder_label', privilege_type: 'UPDATE' },
      { table_name: 'builder_locks', column_name: 'taken_from', privilege_type: 'UPDATE' },
      { table_name: 'builder_locks', column_name: 'updated_at', privilege_type: 'UPDATE' },
      { table_name: 'builder_presence', column_name: 'editing', privilege_type: 'UPDATE' },
      { table_name: 'builder_presence', column_name: 'label', privilege_type: 'UPDATE' },
      { table_name: 'builder_presence', column_name: 'seen_at', privilege_type: 'UPDATE' },
      { table_name: 'connections', column_name: 'current_version', privilege_type: 'UPDATE' },
      { table_name: 'connections', column_name: 'last_checked_at', privilege_type: 'UPDATE' },
      { table_name: 'connections', column_name: 'last_error', privilege_type: 'UPDATE' },
      { table_name: 'connections', column_name: 'status', privilege_type: 'UPDATE' },
      { table_name: 'connections', column_name: 'type', privilege_type: 'UPDATE' },
      { table_name: 'connections', column_name: 'updated_at', privilege_type: 'UPDATE' },
      { table_name: 'eval_runs', column_name: 'finished_at', privilege_type: 'UPDATE' },
      { table_name: 'eval_runs', column_name: 'lease_expires_at', privilege_type: 'UPDATE' },
      { table_name: 'eval_runs', column_name: 'lease_owner', privilege_type: 'UPDATE' },
      { table_name: 'eval_runs', column_name: 'state', privilege_type: 'UPDATE' },
      { table_name: 'integration_marks', column_name: 'dark', privilege_type: 'UPDATE' },
      { table_name: 'integration_marks', column_name: 'light', privilege_type: 'UPDATE' },
      { table_name: 'integration_marks', column_name: 'sha256', privilege_type: 'UPDATE' },
      { table_name: 'integration_marks', column_name: 'updated_at', privilege_type: 'UPDATE' },
      { table_name: 'integrations', column_name: 'current_version', privilege_type: 'UPDATE' },
      { table_name: 'integrations', column_name: 'updated_at', privilege_type: 'UPDATE' },
      { table_name: 'project_grants', column_name: 'created_by', privilege_type: 'UPDATE' },
      { table_name: 'project_grants', column_name: 'role', privilege_type: 'UPDATE' },
      { table_name: 'secrets', column_name: 'revoked_at', privilege_type: 'UPDATE' },
      { table_name: 'secrets', column_name: 'status', privilege_type: 'UPDATE' },
      { table_name: 'security_acceptances', column_name: 'revoked_at', privilege_type: 'UPDATE' },
      { table_name: 'security_acceptances', column_name: 'revoked_by', privilege_type: 'UPDATE' },
      { table_name: 'sessions', column_name: 'last_seen_at', privilege_type: 'UPDATE' },
      { table_name: 'support_grants', column_name: 'revoked_at', privilege_type: 'UPDATE' },
      { table_name: 'support_grants', column_name: 'revoked_by', privilege_type: 'UPDATE' },
      { table_name: 'user_credentials', column_name: 'totp_last_step', privilege_type: 'UPDATE' },
      { table_name: 'user_credentials', column_name: 'updated_at', privilege_type: 'UPDATE' },
      { table_name: 'users', column_name: 'display_name', privilege_type: 'UPDATE' },
      // A spent verify or reset link marks the address verified (REQ-721, REQ-723).
      { table_name: 'users', column_name: 'email_verified_at', privilege_type: 'UPDATE' },
      { table_name: 'workflow_reviews', column_name: 'decided_at', privilege_type: 'UPDATE' },
      { table_name: 'workflow_reviews', column_name: 'decided_by', privilege_type: 'UPDATE' },
      { table_name: 'workflow_reviews', column_name: 'note', privilege_type: 'UPDATE' },
      { table_name: 'workflow_reviews', column_name: 'status', privilege_type: 'UPDATE' },
      { table_name: 'workspace_keys', column_name: 'kek_id', privilege_type: 'UPDATE' },
      { table_name: 'workspace_keys', column_name: 'rewrapped_at', privilege_type: 'UPDATE' },
      { table_name: 'workspace_keys', column_name: 'wrapped_key', privilege_type: 'UPDATE' },
      { table_name: 'workspace_memberships', column_name: 'role', privilege_type: 'UPDATE' },
      { table_name: 'workspace_memberships', column_name: 'updated_at', privilege_type: 'UPDATE' },
    ]);
    // The worker settles a waitpoint and can't move its binding, key or deadline (REQ-284).
    const settle = await db.pool.query<{ column_name: string }>(
      `SELECT column_name FROM information_schema.role_column_grants
       WHERE grantee = 'relay_worker' AND table_schema = current_schema() AND privilege_type = 'UPDATE'
         AND table_name = 'waitpoints' ORDER BY 1`,
    );
    expect(settle.rows.map((r) => r.column_name)).toEqual(['settled_at', 'status']);
    // The outbox drain can clear and settle a row, but never readdress it (REQ-728).
    const outbox = await db.pool.query<{ column_name: string }>(
      `SELECT column_name FROM information_schema.role_column_grants
       WHERE grantee = 'relay_worker' AND table_schema = current_schema() AND privilege_type = 'UPDATE'
         AND table_name = 'email_outbox' ORDER BY 1`,
    );
    const apiOutbox = await db.pool.query<{ column_name: string }>(
      `SELECT column_name FROM information_schema.role_column_grants
       WHERE grantee = 'relay_api' AND table_schema = current_schema() AND privilege_type = 'SELECT'
         AND table_name = 'email_outbox' ORDER BY 1`,
    );
    for (const col of ['subject', 'body_text', 'body_html'])
      expect(apiOutbox.rows.map((r) => r.column_name)).not.toContain(col);
    expect(outbox.rows.map((r) => r.column_name)).toEqual([
      'attempts',
      'body_html',
      'body_text',
      'last_error',
      'lease_expires_at',
      'lease_owner',
      'next_attempt_at',
      'provider_message_id',
      'settled_at',
      'status',
      'subject',
    ]);
    // REQ-283: the api queues a run with no state or lease of its own choosing, and the worker
    // moves a run's state and lease but never what it runs or who started it.
    const evalCols = await db.pool.query<{
      grantee: string;
      privilege_type: string;
      column_name: string;
    }>(
      `SELECT grantee, privilege_type, column_name FROM information_schema.role_column_grants
       WHERE grantee IN ('relay_api', 'relay_worker') AND table_schema = current_schema()
         AND table_name = 'eval_runs' AND privilege_type IN ('INSERT', 'UPDATE') ORDER BY 1, 2, 3`,
    );
    expect(evalCols.rows.map((r) => `${r.grantee} ${r.privilege_type} ${r.column_name}`)).toEqual([
      'relay_api INSERT cases_total',
      'relay_api INSERT created_by',
      'relay_api INSERT id',
      'relay_api INSERT model',
      // REQ-500 part three: the route a run calls, and the version when the caller picks one.
      'relay_api INSERT route',
      'relay_api INSERT route_version',
      'relay_api INSERT suite_name',
      'relay_api INSERT suite_version',
      'relay_api INSERT workspace_id',
      'relay_api UPDATE finished_at',
      'relay_api UPDATE lease_expires_at',
      'relay_api UPDATE lease_owner',
      'relay_api UPDATE state',
      // REQ-500: a schedule's run, queued with its occurrence and no creator.
      'relay_worker INSERT cases_total',
      'relay_worker INSERT id',
      'relay_worker INSERT model',
      'relay_worker INSERT scheduled_for',
      'relay_worker INSERT suite_name',
      'relay_worker INSERT suite_version',
      'relay_worker INSERT workspace_id',
      'relay_worker UPDATE error_code',
      'relay_worker UPDATE error_message',
      'relay_worker UPDATE finished_at',
      'relay_worker UPDATE lease_expires_at',
      'relay_worker UPDATE lease_owner',
      // REQ-500 part three: the version pinned on the first answer, never the route itself.
      'relay_worker UPDATE route_version',
      'relay_worker UPDATE started_at',
      'relay_worker UPDATE state',
    ]);
    // REQ-500: the api saves a schedule's cron, zone and pause and never what a fire records;
    // firing moves a schedule on and never changes its cron, zone or pause.
    const schedCols = await db.pool.query<{
      grantee: string;
      privilege_type: string;
      column_name: string;
    }>(
      `SELECT grantee, privilege_type, column_name FROM information_schema.role_column_grants
       WHERE grantee IN ('relay_api', 'relay_worker') AND table_schema = current_schema()
         AND table_name = 'eval_schedules' AND privilege_type IN ('INSERT', 'UPDATE')
       ORDER BY 1, 2, 3`,
    );
    expect(schedCols.rows.map((r) => `${r.grantee} ${r.privilege_type} ${r.column_name}`)).toEqual([
      'relay_api INSERT created_by',
      'relay_api INSERT cron',
      'relay_api INSERT next_fire_at',
      'relay_api INSERT paused_at',
      'relay_api INSERT suite_name',
      'relay_api INSERT timezone',
      'relay_api INSERT workspace_id',
      'relay_api UPDATE cron',
      'relay_api UPDATE next_fire_at',
      'relay_api UPDATE paused_at',
      'relay_api UPDATE timezone',
      'relay_api UPDATE updated_at',
      'relay_worker UPDATE last_fired_at',
      'relay_worker UPDATE last_run_id',
      'relay_worker UPDATE next_fire_at',
    ]);
    // The worker can only count a throttle window up, never move it (REQ-266).
    const throttleCols = await db.pool.query<{ grantee: string; column_name: string }>(
      `SELECT grantee, column_name FROM information_schema.role_column_grants
       WHERE table_schema = current_schema() AND table_name = 'throttle_buckets'
         AND privilege_type = 'UPDATE' AND grantee LIKE 'relay_%'
       ORDER BY 1, 2`,
    );
    expect(throttleCols.rows).toEqual([{ grantee: 'relay_worker', column_name: 'starts' }]);
    // REQ-781: a support grant's created_at always defaults to now(), so the 7-day bound it
    // anchors can't be dodged by backdating the row.
    const grantInsert = await db.pool.query<{ column_name: string }>(
      `SELECT column_name FROM information_schema.role_column_grants
       WHERE grantee = 'relay_api' AND table_schema = current_schema() AND privilege_type = 'INSERT'
         AND table_name = 'support_grants' ORDER BY 1`,
    );
    expect(grantInsert.rows.map((r) => r.column_name)).toEqual([
      'expires_at',
      'granted_by',
      'id',
      'org_id',
    ]);
    // The api names every audit column but id, occurred_at and tx_id, which keep their defaults.
    const audit = await db.pool.query<{ column_name: string }>(
      `SELECT column_name FROM information_schema.role_column_grants
       WHERE grantee = 'relay_api' AND table_schema = current_schema() AND privilege_type = 'INSERT'
         AND table_name = 'audit_events' ORDER BY 1`,
    );
    expect(audit.rows.map((r) => r.column_name)).toEqual([
      'action',
      'actor_id',
      'actor_type',
      'area',
      'channel',
      'outcome',
      'request_id',
      'summary',
      'target_id',
      'target_type',
      'trace_id',
      'workspace_id',
    ]);
    const roles = await db.pool.query<{ rolname: string; rolcanlogin: boolean; rolsuper: boolean }>(
      `SELECT rolname, rolcanlogin, rolsuper FROM pg_roles WHERE rolname = ANY($1) ORDER BY 1`,
      [[...ROLES]],
    );
    expect(roles.rows).toEqual([
      { rolname: 'relay_api', rolcanlogin: false, rolsuper: false },
      { rolname: 'relay_purge', rolcanlogin: false, rolsuper: false },
      { rolname: 'relay_worker', rolcanlogin: false, rolsuper: false },
    ]);
  });

  it('REQ-218: the worker opens a pending gate but can never decide one', async () => {
    const runId = await gateStep();
    await allowed('relay_worker', INSERT_APPROVAL, ['apr_w1', runId, 'pending', null, null]);
    const policy = await denied('relay_worker', INSERT_APPROVAL, [
      'apr_w2',
      runId,
      'approved',
      'worker',
      new Date(),
    ]);
    expect(policy).toContain('row-level security');
    await db.pool.query(INSERT_APPROVAL, ['apr_w3', runId, 'pending', null, null]);
    await denied('relay_worker', `UPDATE approvals SET status = 'approved' WHERE id = 'apr_w3'`);
    await denied('relay_worker', `DELETE FROM approvals WHERE id = 'apr_w3'`);
    // It still reads gates, as it must after a decision.
    await as('relay_worker', async (c) => {
      const res = await c.query(`SELECT id FROM approvals WHERE id = 'apr_w3'`);
      expect(res.rowCount).toBe(1);
    });
  });

  it("REQ-285: the worker opens a child_run waitpoint with its request, but can't mark it received or rewrite its request", async () => {
    const runId = await gateStep();
    await allowed(
      'relay_worker',
      `INSERT INTO waitpoints (id, run_id, workspace_id, node_id, step_seq, event_name, match_key, deadline_at, kind, request)
        VALUES ('wpt_c1', $1, 'ws_default', 'gate', 1, 'relay:child_run', 'wf_child', now() + interval '1 hour', 'child_run', '{"workflow_id":"wf_child","input":{}}')`,
      [runId],
    );
    await denied(
      'relay_worker',
      `UPDATE waitpoints SET status = 'received', payload = '{}', settled_at = now() WHERE id = 'wpt_c1'`,
    );
    await denied('relay_worker', `UPDATE waitpoints SET request = '{}' WHERE id = 'wpt_c1'`);
    await denied('relay_worker', `UPDATE waitpoints SET kind = 'event' WHERE id = 'wpt_c1'`);
  });

  it('REQ-284: the worker opens a pending waitpoint and may time it out or close it, but never mark it received', async () => {
    const runId = await gateStep();
    const insert = `INSERT INTO waitpoints (id, run_id, workspace_id, node_id, step_seq, event_name, match_key, status, payload, deadline_at, settled_at)
      VALUES ($1, $2, 'ws_default', 'gate', 1, 'customer.reply', 'k', $3, $4, now() + interval '1 hour', $5)`;
    await allowed('relay_worker', insert, ['wpt_w1', runId, 'pending', null, null]);
    const policy = await denied('relay_worker', insert, [
      'wpt_w2',
      runId,
      'received',
      '{}',
      new Date(),
    ]);
    expect(policy).toContain('row-level security');
    await db.pool.query(insert, ['wpt_w3', runId, 'pending', null, null]);
    await denied(
      'relay_worker',
      `UPDATE waitpoints SET status = 'received', payload = '{}', settled_at = now() WHERE id = 'wpt_w3'`,
    );
    await denied('relay_worker', `DELETE FROM waitpoints WHERE id = 'wpt_w3'`);
    await denied(
      'relay_worker',
      `UPDATE waitpoints SET deadline_at = now() + interval '1 day' WHERE id = 'wpt_w3'`,
    );
    await allowed(
      'relay_worker',
      `UPDATE waitpoints SET status = 'timed_out', settled_at = now() WHERE id = 'wpt_w3'`,
    );
    await db.pool.query(insert, ['wpt_w4', await gateStep(), 'pending', null, null]);
    await as('relay_worker', async (c) => {
      const res = await c.query(
        `UPDATE waitpoints SET status = 'closed', settled_at = now() WHERE id = 'wpt_w4'`,
      );
      expect(res.rowCount).toBe(1);
    });
    // A settled row is out of the worker's reach: its update matches nothing.
    await db.pool.query(
      `UPDATE waitpoints SET status = 'timed_out', settled_at = now() WHERE id = 'wpt_w3'`,
    );
    await as('relay_worker', async (c) => {
      const res = await c.query(`UPDATE waitpoints SET status = 'closed' WHERE id = 'wpt_w3'`);
      expect(res.rowCount).toBe(0);
    });
  });

  it("REQ-218: the worker can't read identity or keys, or delete runs; the api deletes nothing but sessions, login throttle rows, rate limit buckets, schedules and Slack links and codes", async () => {
    for (const table of [
      'account_tokens',
      'terms_acceptances',
      'api_keys',
      'users',
      'org_memberships',
      'pgmigrations',
      'sessions',
      'login_throttle',
      'rate_limit_buckets',
      'user_credentials',
      'user_identities',
      'totp_enrolments',
    ]) {
      await denied('relay_worker', `SELECT 1 FROM ${table} LIMIT 1`);
    }
    const runId = await gateStep();
    await denied('relay_worker', 'DELETE FROM runs WHERE id = $1', [runId]);
    for (const table of [
      'runs',
      'workflows',
      'steps',
      'approvals',
      'jobs',
      'api_keys',
      'user_identities',
      'secrets',
      'workspace_keys',
      'connections',
      'connection_versions',
      'integrations',
      'integration_versions',
      'integration_defs',
      'integration_operations',
    ]) {
      await denied('relay_api', `DELETE FROM ${table}`);
    }
    await denied('relay_api', `UPDATE user_identities SET subject = 'other'`);
    await denied('relay_api', `UPDATE secrets SET ciphertext = '\\x00'`);
    await denied('relay_api', `UPDATE connection_versions SET ciphertext = '\\x00'`);
    await denied('relay_api', `UPDATE integration_operations SET params_check = '{}'`);
    await denied('relay_api', 'TRUNCATE runs CASCADE');
    // Gates are the worker's to open; the api only decides them.
    await denied('relay_api', INSERT_APPROVAL, ['apr_a1', runId, 'pending', null, null]);
    await denied('relay_api', 'CREATE TABLE sneaky (id int)');
    await denied('relay_worker', 'ALTER TABLE approvals DISABLE ROW LEVEL SECURITY');
  });

  it('REQ-218: the api decides a gate; purge deletes a run and its rows go with it', async () => {
    const runId = await gateStep();
    await db.pool.query(INSERT_APPROVAL, ['apr_p1', runId, 'pending', null, null]);
    await allowed(
      'relay_api',
      `UPDATE approvals SET status = 'approved', decided_by = 'demo', decided_at = now() WHERE id = 'apr_p1'`,
    );
    await as('relay_purge', async (c) => {
      await c.query('DELETE FROM runs WHERE id = $1', [runId]);
      const left = await c.query<{ n: number }>(
        `SELECT (SELECT count(*) FROM steps WHERE run_id = $1)::int
              + (SELECT count(*) FROM approvals WHERE run_id = $1)::int
              + (SELECT count(*) FROM jobs WHERE run_id = $1)::int AS n`,
        [runId],
      );
      expect(left.rows[0]?.n).toBe(0);
    });
    await denied('relay_purge', `UPDATE runs SET status = 'failed' WHERE id = $1`, [runId]);
    await denied('relay_purge', 'SELECT 1 FROM workflows LIMIT 1');
  });

  it('REQ-284: purge deletes a run and its waitpoints go with it', async () => {
    const runId = await gateStep();
    await db.pool.query(
      `INSERT INTO waitpoints (id, run_id, workspace_id, node_id, step_seq, event_name, match_key, deadline_at)
       VALUES ('wpt_p1', $1, 'ws_default', 'gate', 1, 'customer.reply', 'k', now() + interval '1 hour')`,
      [runId],
    );
    await as('relay_purge', async (c) => {
      await c.query('DELETE FROM runs WHERE id = $1', [runId]);
      const left = await c.query(`SELECT 1 FROM waitpoints WHERE run_id = $1`, [runId]);
      expect(left.rowCount).toBe(0);
    });
  });

  it('REQ-230: purge deletes a run that was re-run; the re-run stays and forgets it', async () => {
    const wf = await insertWorkflow(db.pool);
    const original = await insertQueuedRun(db.pool, { workflowId: wf });
    const again = await insertQueuedRun(db.pool, { workflowId: wf });
    await db.pool.query('UPDATE runs SET rerun_of = $2 WHERE id = $1', [again, original]);
    // as() rolls back, so the check runs inside the purge's own transaction.
    await as('relay_purge', async (c) => {
      expect((await c.query('DELETE FROM runs WHERE id = $1', [original])).rowCount).toBe(1);
      const left = await c.query<{ rerun_of: string | null }>(
        'SELECT rerun_of FROM runs WHERE id = $1',
        [again],
      );
      expect(left.rows).toEqual([{ rerun_of: null }]);
    });
  });

  it('REQ-229: purge deleting a run takes its trigger key with it; the worker never sees keys', async () => {
    const wf = await insertWorkflow(db.pool);
    const runId = await insertQueuedRun(db.pool, { workflowId: wf });
    await db.pool.query(
      `INSERT INTO trigger_idempotency_keys (workspace_id, workflow_id, idempotency_key, request_sha256, run_id)
       VALUES ('ws_default', $1, 'k-purge', decode(repeat('ab', 32), 'hex'), $2)`,
      [wf, runId],
    );
    await denied('relay_worker', 'SELECT 1 FROM trigger_idempotency_keys LIMIT 1');
    await denied('relay_api', 'DELETE FROM trigger_idempotency_keys');
    await as('relay_purge', async (c) => {
      await c.query('DELETE FROM runs WHERE id = $1', [runId]);
      // The cascade runs as the table owner, so purge needs no grant on the key table.
      await c.query('RESET ROLE');
      const left = await c.query(
        `SELECT 1 FROM trigger_idempotency_keys WHERE idempotency_key = 'k-purge'`,
      );
      expect(left.rowCount).toBe(0);
    });
  });

  it('REQ-218: the owner, which the graded stack connects as, is not held by the new policy', async () => {
    const runId = await gateStep();
    await db.pool.query(INSERT_APPROVAL, ['apr_o1', runId, 'approved', 'demo', new Date()]);
    const res = await db.pool.query<{ relforcerowsecurity: boolean }>(
      `SELECT relforcerowsecurity FROM pg_class WHERE relname = 'approvals'`,
    );
    expect(res.rows[0]?.relforcerowsecurity).toBe(false);
  });
});
