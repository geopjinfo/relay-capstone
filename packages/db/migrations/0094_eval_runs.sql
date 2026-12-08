-- Up Migration
-- Eval runs and their case results (REQ-283 part two, D-1672). The api queues a run of one suite
-- version; a worker leases it and stores one result per case as it goes, so a reclaimed run
-- resumes at the first case with no result.
SET lock_timeout = '5s';

CREATE TABLE eval_runs (
  id               text PRIMARY KEY CHECK (id ~ '^evr_[0-9a-f-]{36}$'),
  workspace_id     text NOT NULL,
  suite_name       text NOT NULL,
  suite_version    integer NOT NULL,
  -- NULL runs on the worker's default model.
  model            text CHECK (char_length(model) BETWEEN 1 AND 200),
  state            text NOT NULL DEFAULT 'queued'
    CHECK (state IN ('queued', 'running', 'succeeded', 'failed', 'cancelled')),
  cases_total      integer NOT NULL CHECK (cases_total BETWEEN 1 AND 200),
  -- Why a run failed as a whole (an unknown model, say); case failures are results.
  error_code       text CHECK (char_length(error_code) BETWEEN 1 AND 100),
  error_message    text CHECK (char_length(error_message) BETWEEN 1 AND 500),
  lease_owner      text,
  lease_expires_at timestamptz,
  created_by       text CHECK (char_length(created_by) BETWEEN 1 AND 200),
  created_at       timestamptz NOT NULL DEFAULT now(),
  started_at       timestamptz,
  finished_at      timestamptz,
  FOREIGN KEY (workspace_id, suite_name, suite_version)
    REFERENCES eval_suites (workspace_id, name, version),
  -- Results name their run with its workspace, so a result can't land under another one.
  UNIQUE (id, workspace_id),
  CHECK ((state IN ('succeeded', 'failed', 'cancelled')) = (finished_at IS NOT NULL)),
  CHECK (state = 'running' OR lease_owner IS NULL),
  -- An owner with no expiry could never be reclaimed and would hold an active slot for good.
  CHECK ((lease_owner IS NULL) = (lease_expires_at IS NULL)),
  CHECK ((error_code IS NULL) = (error_message IS NULL))
);

-- The api's active-run count per workspace.
CREATE INDEX eval_runs_active ON eval_runs (workspace_id, created_at)
  WHERE state IN ('queued', 'running');
-- The worker's claim across every workspace, oldest first.
CREATE INDEX eval_runs_claim ON eval_runs (created_at) WHERE state IN ('queued', 'running');
CREATE INDEX eval_runs_listed ON eval_runs (workspace_id, created_at DESC, id DESC);

CREATE TABLE eval_results (
  run_id            text NOT NULL,
  workspace_id      text NOT NULL,
  case_index        integer NOT NULL CHECK (case_index BETWEEN 0 AND 199),
  case_id           text NOT NULL CHECK (char_length(case_id) BETWEEN 1 AND 64),
  outcome           text NOT NULL CHECK (outcome IN ('pass', 'fail', 'error')),
  -- The answer that validated; NULL when none did.
  output            jsonb CHECK (octet_length(output::text) <= 65536),
  mismatched        text[] NOT NULL DEFAULT '{}',
  error_code        text CHECK (char_length(error_code) BETWEEN 1 AND 100),
  model_returned    text CHECK (char_length(model_returned) BETWEEN 1 AND 200),
  prompt_tokens     integer NOT NULL DEFAULT 0 CHECK (prompt_tokens >= 0),
  completion_tokens integer NOT NULL DEFAULT 0 CHECK (completion_tokens >= 0),
  -- NULL when the model has no price in ai_prices.
  cost_micros       bigint CHECK (cost_micros >= 0),
  latency_ms        integer CHECK (latency_ms >= 0),
  created_at        timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (run_id, case_index),
  FOREIGN KEY (run_id, workspace_id) REFERENCES eval_runs (id, workspace_id) ON DELETE CASCADE,
  CHECK ((outcome = 'error') = (error_code IS NOT NULL)),
  CHECK (outcome = 'error' OR output IS NOT NULL),
  CHECK (outcome = 'fail' OR cardinality(mismatched) = 0)
);

-- The api queues and cancels runs and reads results. Nothing deletes runs yet: retention for
-- them is a follow-up (D-1672). A new run is always queued with no lease, so the api inserts
-- only the columns that say what to run.
GRANT SELECT ON eval_runs TO relay_api;
GRANT INSERT (id, workspace_id, suite_name, suite_version, model, cases_total, created_by)
  ON eval_runs TO relay_api;
GRANT UPDATE (state, finished_at, lease_owner, lease_expires_at) ON eval_runs TO relay_api;
GRANT SELECT ON eval_results TO relay_api;
-- The worker reads the version it runs, leases and finishes runs, and stores each result once.
GRANT SELECT ON eval_suites TO relay_worker;
GRANT SELECT ON eval_runs TO relay_worker;
GRANT UPDATE (state, lease_owner, lease_expires_at, started_at, finished_at, error_code, error_message)
  ON eval_runs TO relay_worker;
GRANT SELECT, INSERT ON eval_results TO relay_worker;

ALTER TABLE eval_runs ENABLE ROW LEVEL SECURITY;
CREATE POLICY eval_runs_worker ON eval_runs FOR ALL TO relay_worker USING (true) WITH CHECK (true);
CREATE POLICY eval_runs_api ON eval_runs FOR ALL TO relay_api USING (true) WITH CHECK (true);
CREATE POLICY eval_runs_api_workspace ON eval_runs AS RESTRICTIVE
  FOR ALL TO relay_api
  USING (workspace_id = current_setting('relay.workspace_id', true))
  WITH CHECK (workspace_id = current_setting('relay.workspace_id', true));

ALTER TABLE eval_results ENABLE ROW LEVEL SECURITY;
CREATE POLICY eval_results_worker ON eval_results FOR ALL TO relay_worker
  USING (true) WITH CHECK (true);
CREATE POLICY eval_results_api ON eval_results FOR ALL TO relay_api USING (true) WITH CHECK (true);
CREATE POLICY eval_results_api_workspace ON eval_results AS RESTRICTIVE
  FOR ALL TO relay_api
  USING (workspace_id = current_setting('relay.workspace_id', true))
  WITH CHECK (workspace_id = current_setting('relay.workspace_id', true));

CREATE POLICY eval_suites_worker ON eval_suites FOR SELECT TO relay_worker USING (true);
