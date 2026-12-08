-- Up Migration
-- Eval schedules (REQ-500 part two, D-1676). A suite may have one cron schedule, read the way
-- REQ-233 reads a workflow's. Workers poll for due rows with SKIP LOCKED (no leader) and fire one
-- in a single transaction: claim the row, queue a run of the suite's newest version, move
-- next_fire_at on. eval_runs.scheduled_for names the occurrence a run fired for, and a unique
-- index makes a second run for the same occurrence impossible.
SET lock_timeout = '5s';

CREATE TABLE eval_schedules (
  workspace_id  text NOT NULL REFERENCES workspaces (id),
  suite_name    text NOT NULL CHECK (suite_name ~ '^[a-z0-9][a-z0-9_.-]{0,63}$'),
  cron          text NOT NULL CHECK (char_length(cron) BETWEEN 9 AND 200),
  -- IANA zone the cron is read in, stored canonical.
  timezone      text NOT NULL DEFAULT 'UTC' CHECK (char_length(timezone) BETWEEN 1 AND 64),
  -- Null once the cron has no further occurrence.
  next_fire_at  timestamptz,
  paused_at     timestamptz,
  last_fired_at timestamptz,
  -- The run the last fire queued; a skipped or refused occurrence leaves it as it was.
  last_run_id   text CHECK (last_run_id ~ '^evr_[0-9a-f-]{36}$'),
  created_by    text CHECK (char_length(created_by) BETWEEN 1 AND 200),
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (workspace_id, suite_name)
);
-- The workers' poll: due, unpaused rows in fire order, across workspaces.
CREATE INDEX eval_schedules_due ON eval_schedules (next_fire_at) WHERE paused_at IS NULL;

-- The occurrence a scheduled run fired for; null for a run started by hand.
ALTER TABLE eval_runs ADD COLUMN scheduled_for timestamptz;
-- At most one run per occurrence. Partial, so it holds only scheduled runs.
CREATE UNIQUE INDEX eval_runs_schedule_occurrence
  ON eval_runs (workspace_id, suite_name, scheduled_for) WHERE scheduled_for IS NOT NULL;

-- The api keeps the schedule; the worker fires it and queues the run it fires.
-- Column grants: the api never writes what a fire records (last_fired_at, last_run_id) or a
-- row's creation time.
GRANT SELECT, DELETE ON eval_schedules TO relay_api;
GRANT INSERT (workspace_id, suite_name, cron, timezone, next_fire_at, paused_at, created_by)
  ON eval_schedules TO relay_api;
GRANT UPDATE (cron, timezone, next_fire_at, paused_at, updated_at) ON eval_schedules TO relay_api;
GRANT SELECT ON eval_schedules TO relay_worker;
GRANT UPDATE (next_fire_at, last_fired_at, last_run_id) ON eval_schedules TO relay_worker;
GRANT INSERT (id, workspace_id, suite_name, suite_version, model, cases_total, scheduled_for)
  ON eval_runs TO relay_worker;

ALTER TABLE eval_schedules ENABLE ROW LEVEL SECURITY;
CREATE POLICY eval_schedules_worker ON eval_schedules FOR ALL TO relay_worker
  USING (true) WITH CHECK (true);
CREATE POLICY eval_schedules_api ON eval_schedules FOR ALL TO relay_api USING (true) WITH CHECK (true);
CREATE POLICY eval_schedules_api_workspace ON eval_schedules AS RESTRICTIVE
  FOR ALL TO relay_api
  USING (workspace_id = current_setting('relay.workspace_id', true))
  WITH CHECK (workspace_id = current_setting('relay.workspace_id', true));
