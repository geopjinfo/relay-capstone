-- Up Migration
-- AI budget holds (REQ-417 part two, D-1353). Before an ai step calls the model, the worker holds
-- what the attempt can cost at most against the budgets it spends inside; the attempt's result
-- checkpoint books the real cost in ai_cost_ledger and drops the hold. A hold left by a crash or
-- a lost lease stops counting at expires_at.
SET lock_timeout = '5s';

CREATE TABLE ai_budget_holds (
  run_id       text NOT NULL,
  step_seq     integer NOT NULL CHECK (step_seq > 0),
  attempt      integer NOT NULL CHECK (attempt > 0),
  workspace_id text NOT NULL,
  workflow_id  text NOT NULL,
  hold_micros  bigint NOT NULL CHECK (hold_micros >= 0),
  expires_at   timestamptz NOT NULL,
  created_at   timestamptz NOT NULL DEFAULT now(),
  -- No foreign key to runs: a hold is gone long before retention can delete its run.
  CONSTRAINT ai_budget_holds_pkey PRIMARY KEY (run_id, step_seq, attempt)
);
CREATE INDEX ai_budget_holds_workspace_idx ON ai_budget_holds (workspace_id, expires_at);

-- Only workers hold and drop spend; the api never reads holds.
GRANT SELECT, INSERT, UPDATE, DELETE ON ai_budget_holds TO relay_worker;
ALTER TABLE ai_budget_holds ENABLE ROW LEVEL SECURITY;
CREATE POLICY ai_budget_holds_worker ON ai_budget_holds FOR ALL TO relay_worker
  USING (true) WITH CHECK (true);
-- Held to the api's workspace like every tenant table (REQ-219), though the api has no grant.
CREATE POLICY ai_budget_holds_api_workspace ON ai_budget_holds AS RESTRICTIVE
  FOR ALL TO relay_api
  USING (workspace_id = current_setting('relay.workspace_id', true))
  WITH CHECK (workspace_id = current_setting('relay.workspace_id', true));
