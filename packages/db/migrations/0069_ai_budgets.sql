-- Up Migration
-- AI budgets (REQ-417 part one, D-1352). One row per budget a workspace sets, in micro-dollars:
-- the workspace's per calendar month (UTC), a workflow's per month, and a cap per run, either for
-- every run in the workspace (workflow_id '') or for one workflow's runs. Spend is read from
-- ai_cost_ledger; the worker's holds against these budgets come in part two.
SET lock_timeout = '5s';

CREATE TABLE ai_budgets (
  workspace_id text NOT NULL,
  scope        text NOT NULL CHECK (scope IN ('workspace', 'workflow', 'run')),
  -- '' rather than NULL so the key is plain: none for the workspace, every workflow for a run cap.
  workflow_id  text NOT NULL DEFAULT '' CHECK (char_length(workflow_id) <= 512),
  -- Up to $1,000,000,000: far past any real budget, and safe to add up in a bigint.
  limit_micros bigint NOT NULL CHECK (limit_micros BETWEEN 0 AND 1000000000000000),
  updated_at   timestamptz NOT NULL DEFAULT now(),
  updated_by   text CHECK (char_length(updated_by) <= 200),
  CONSTRAINT ai_budgets_pkey PRIMARY KEY (workspace_id, scope, workflow_id),
  CONSTRAINT ai_budgets_scope_shape CHECK (
    CASE scope
      WHEN 'workspace' THEN workflow_id = ''
      WHEN 'workflow' THEN workflow_id <> ''
      ELSE true
    END
  )
);

-- Admins set and remove budgets; nothing moves a row to another workspace, scope or workflow.
GRANT SELECT, INSERT, DELETE ON ai_budgets TO relay_api;
GRANT UPDATE (limit_micros, updated_at, updated_by) ON ai_budgets TO relay_api;
-- Workers read them to hold spend against them (part two).
GRANT SELECT ON ai_budgets TO relay_worker;
ALTER TABLE ai_budgets ENABLE ROW LEVEL SECURITY;
CREATE POLICY ai_budgets_worker ON ai_budgets FOR SELECT TO relay_worker USING (true);
CREATE POLICY ai_budgets_api ON ai_budgets FOR ALL TO relay_api USING (true) WITH CHECK (true);
CREATE POLICY ai_budgets_api_workspace ON ai_budgets AS RESTRICTIVE
  FOR ALL TO relay_api
  USING (workspace_id = current_setting('relay.workspace_id', true))
  WITH CHECK (workspace_id = current_setting('relay.workspace_id', true));
