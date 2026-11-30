-- Up Migration
-- Bulk cancel and re-run by filter (REQ-232, D-327). A request freezes the runs its filter
-- matched into bulk_action_runs, in one statement, so the set can't grow while it is worked
-- through (a bulk re-run of failed runs never picks up its own failed re-runs). The api works
-- the items in the background, one run per transaction, at a capped rate: each transaction
-- locks its item with SKIP LOCKED, cancels or re-runs the run through the same service code as
-- the single-run routes, and records the outcome, so a crash can neither repeat a re-run nor
-- lose one, and a bulk action can't hold a lock across many runs.
SET lock_timeout = '5s';

CREATE TABLE bulk_actions (
  id            text PRIMARY KEY,
  workspace_id  text NOT NULL REFERENCES workspaces (id),
  action        text NOT NULL CHECK (action IN ('cancel', 'rerun')),
  -- The list filter as sent (REQ-225 names), kept for the audit trail and the progress view.
  filter        jsonb NOT NULL CHECK (jsonb_typeof(filter) = 'object'),
  -- Re-run only: which version each run executes (D-326).
  version       text CHECK (version IN ('original', 'current')),
  status        text NOT NULL DEFAULT 'queued'
                CHECK (status IN ('queued', 'running', 'done', 'stopped')),
  total         integer NOT NULL CHECK (total >= 0),
  -- Who asked, so each run's audit row names the requester, not the api (REQ-215).
  actor_type    text NOT NULL CHECK (actor_type IN ('user', 'api_key', 'demo_token', 'system')),
  actor_id      text,
  channel       text NOT NULL CHECK (channel IN ('console', 'api', 'cli', 'scheduler', 'system')),
  request_id    text,
  trace_id      text,
  created_at    timestamptz NOT NULL DEFAULT now(),
  finished_at   timestamptz,
  CONSTRAINT bulk_actions_version_for_rerun CHECK ((action = 'rerun') = (version IS NOT NULL)),
  CONSTRAINT bulk_actions_finished_when_ended
    CHECK ((status IN ('done', 'stopped')) = (finished_at IS NOT NULL)),
  UNIQUE (id, workspace_id)
);
-- One active bulk action per workspace: two at once could overlap and double the load the cap
-- is there to bound. A second request gets 409 bulk_action_active.
CREATE UNIQUE INDEX bulk_actions_one_active ON bulk_actions (workspace_id)
  WHERE status IN ('queued', 'running');

-- No foreign key to runs: an item outlives its run's purge (the run is then skipped as gone),
-- so retention (REQ-267) never has to touch this table first.
CREATE TABLE bulk_action_runs (
  bulk_action_id text NOT NULL,
  workspace_id   text NOT NULL,
  run_id         text NOT NULL,
  -- Null until worked; then what happened to the run.
  outcome        text CHECK (outcome IN ('done', 'skipped', 'failed')),
  -- Why a run was skipped or failed: an api error code (run_already_terminal, ...).
  code           text CHECK (char_length(code) BETWEEN 1 AND 64),
  -- Re-run only: the run it started.
  new_run_id     text,
  -- Transient failures (a publish in between, a database error) before it is given up.
  attempts       smallint NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  -- After a transient failure the item waits until then, so its next try isn't in the same tick.
  retry_after    timestamptz,
  -- The order the filter listed it in; items are worked oldest run first.
  seq            integer NOT NULL CHECK (seq >= 0),
  done_at        timestamptz,
  PRIMARY KEY (bulk_action_id, run_id),
  CONSTRAINT bulk_action_runs_action_fkey FOREIGN KEY (bulk_action_id, workspace_id)
    REFERENCES bulk_actions (id, workspace_id) ON DELETE CASCADE,
  CONSTRAINT bulk_action_runs_outcome_fields
    CHECK ((outcome IS NULL) = (done_at IS NULL) AND (outcome = 'done' OR new_run_id IS NULL))
);
-- The processor's next items: pending, in order.
CREATE INDEX bulk_action_runs_pending_idx ON bulk_action_runs (bulk_action_id, seq)
  WHERE outcome IS NULL;

GRANT SELECT, INSERT, UPDATE ON bulk_actions, bulk_action_runs TO relay_api;

ALTER TABLE bulk_actions ENABLE ROW LEVEL SECURITY;
CREATE POLICY bulk_actions_api ON bulk_actions FOR ALL TO relay_api USING (true) WITH CHECK (true);
CREATE POLICY bulk_actions_api_workspace ON bulk_actions AS RESTRICTIVE FOR ALL TO relay_api
  USING (workspace_id = current_setting('relay.workspace_id', true))
  WITH CHECK (workspace_id = current_setting('relay.workspace_id', true));

ALTER TABLE bulk_action_runs ENABLE ROW LEVEL SECURITY;
CREATE POLICY bulk_action_runs_api ON bulk_action_runs FOR ALL TO relay_api
  USING (true) WITH CHECK (true);
CREATE POLICY bulk_action_runs_api_workspace ON bulk_action_runs AS RESTRICTIVE FOR ALL
  TO relay_api
  USING (workspace_id = current_setting('relay.workspace_id', true))
  WITH CHECK (workspace_id = current_setting('relay.workspace_id', true));
