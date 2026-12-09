-- Up Migration
-- REQ-338 part two (D-1937). A live simulation's model calls are real spend, so the api books them
-- in ai_cost_ledger beside the workers' run calls, marked origin 'simulation' under a run_sim_ id
-- that no real run id can take (those never have a second underscore). They then count toward
-- every monthly budget and spend roll-up with no second table to add in. The api may insert only
-- simulation rows for its own workspace, and reads live holds so a simulation can't take room a
-- running step holds. A constant default adds the column without a rewrite; the checks are
-- validated by 0129 in its own transaction, so booking keeps running through the scan.
SET lock_timeout = '5s';

-- Holds first: a worker's hold transaction reads holds before it books the ledger, so taking the
-- two locks in the same order can't deadlock with it.
GRANT SELECT ON ai_budget_holds TO relay_api;
CREATE POLICY ai_budget_holds_api_read ON ai_budget_holds FOR SELECT TO relay_api USING (true);

ALTER TABLE ai_cost_ledger ADD COLUMN origin text NOT NULL DEFAULT 'run';
ALTER TABLE ai_cost_ledger
  ADD CONSTRAINT ai_cost_ledger_origin_check CHECK (origin IN ('run', 'simulation')) NOT VALID;
-- A simulation row is always under a simulation id and a run row never is, so no row of either
-- kind can sit on the other's key and push a real booking out through ON CONFLICT DO NOTHING.
ALTER TABLE ai_cost_ledger
  ADD CONSTRAINT ai_cost_ledger_origin_run_id CHECK (
    (origin = 'simulation') = (run_id ~ '^run_sim_[0-9a-f]{32}$')
  ) NOT VALID;

GRANT INSERT ON ai_cost_ledger TO relay_api;
-- Permissive for inserts of simulation rows only; the restrictive workspace policy from 0068
-- still applies on top, so a row must also be the api's own workspace.
CREATE POLICY ai_cost_ledger_api_simulation ON ai_cost_ledger FOR INSERT TO relay_api
  WITH CHECK (origin = 'simulation' AND run_id ~ '^run_sim_[0-9a-f]{32}$');
