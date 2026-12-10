-- Up Migration
-- REQ-714 part three. The worker role gets the api's kind of rule: a RESTRICTIVE policy holds it
-- to the rows of the workspace its transaction names in `relay.workspace_id`. The worker sets it
-- on every transaction (D-2018): the leased run's workspace, or '*' for the claims, the queue
-- gauges, the outbound webhook sender, the eval queue and the audit sealer, which span
-- workspaces. With the setting missing the worker sees no rows and can write none.
-- The owner, which the graded stack connects as, bypasses RLS (no FORCE), so graded runs are
-- unchanged.
SET lock_timeout = '5s';

DO $$
DECLARE
  t text;
BEGIN
  -- In the engine lock order first (jobs, approvals, runs), then the rest.
  FOREACH t IN ARRAY ARRAY[
    'jobs', 'approvals', 'runs', 'steps', 'workflows', 'waitpoints',
    'secrets', 'workspace_keys', 'connections', 'connection_versions', 'connection_tokens',
    'connection_grants', 'ai_run_keys', 'ai_budgets', 'ai_budget_holds', 'ai_cost_ledger',
    'retry_policies', 'throttle_buckets', 'integration_versions', 'integration_operations',
    'webhook_endpoints', 'webhook_deliveries', 'knowledge_bases', 'kb_documents', 'kb_chunks',
    'eval_suites', 'eval_runs', 'eval_results', 'eval_schedules', 'audit_events', 'audit_seals'
  ] LOOP
    -- The knowledge tables exist only where pgvector does (migration 0105).
    CONTINUE WHEN to_regclass(t) IS NULL;
    EXECUTE format(
      $f$CREATE POLICY %I ON %I AS RESTRICTIVE FOR ALL TO relay_worker
           USING (workspace_id = current_setting('relay.workspace_id', true)
                  OR current_setting('relay.workspace_id', true) = '*')
           WITH CHECK (workspace_id = current_setting('relay.workspace_id', true)
                       OR current_setting('relay.workspace_id', true) = '*')$f$,
      t || '_worker_workspace', t);
  END LOOP;
END
$$;

-- Only the fair claim, under '*', reads or stamps the org marks; no workspace-scoped worker
-- transaction has a reason to see any org's mark.
CREATE POLICY org_claim_marks_worker_all ON org_claim_marks AS RESTRICTIVE FOR ALL TO relay_worker
  USING (current_setting('relay.workspace_id', true) = '*')
  WITH CHECK (current_setting('relay.workspace_id', true) = '*');

-- '*' is the worker's cross-workspace value; no workspace may have it as its id. Last, so the
-- table locks follow the app's order: jobs, approvals, runs, the rest, then workspaces.
ALTER TABLE workspaces ADD CONSTRAINT workspaces_id_not_all CHECK (id <> '*');
