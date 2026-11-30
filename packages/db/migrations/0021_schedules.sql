-- Up Migration
-- Schedules (REQ-233, D-325). A published workflow whose trigger is `schedule` has one row here,
-- kept in step with its serving version by publish. Every api replica polls for due rows with
-- SKIP LOCKED (no leader), and fires one in a single transaction: claim the row, insert the run
-- and its job, move next_fire_at on. runs.scheduled_for names the occurrence a run fired for,
-- and a unique index makes a second run for the same occurrence impossible.
SET lock_timeout = '5s';

CREATE TABLE schedules (
  workspace_id   text NOT NULL REFERENCES workspaces (id),
  workflow_id    text NOT NULL,
  cron           text NOT NULL CHECK (char_length(cron) BETWEEN 9 AND 200),
  -- IANA zone the cron is read in; DST gaps and repeats are resolved when next_fire_at is set.
  timezone       text NOT NULL DEFAULT 'UTC' CHECK (char_length(timezone) BETWEEN 1 AND 64),
  overlap        text NOT NULL DEFAULT 'skip' CHECK (overlap IN ('skip', 'allow')),
  catch_up       text NOT NULL DEFAULT 'once' CHECK (catch_up IN ('once', 'none')),
  -- Null once the cron has no further occurrence.
  next_fire_at   timestamptz,
  paused_at      timestamptz,
  last_fired_at  timestamptz,
  -- Set when a fire was refused for now or threw: the row is not claimed again before this, so
  -- one failing schedule can't hold every poll on the earliest due row. A fire clears it.
  retry_after    timestamptz,
  created_at     timestamptz NOT NULL DEFAULT now(),
  updated_at     timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (workspace_id, workflow_id),
  CONSTRAINT schedules_workflow_fkey FOREIGN KEY (workflow_id, workspace_id)
    REFERENCES workflows (id, workspace_id) ON DELETE CASCADE
);
-- The poll: due, unpaused rows in fire order.
CREATE INDEX schedules_due_idx ON schedules (next_fire_at) WHERE paused_at IS NULL;

GRANT SELECT, INSERT, UPDATE, DELETE ON schedules TO relay_api;

ALTER TABLE schedules ENABLE ROW LEVEL SECURITY;
CREATE POLICY schedules_api ON schedules FOR ALL TO relay_api USING (true) WITH CHECK (true);
CREATE POLICY schedules_api_workspace ON schedules AS RESTRICTIVE FOR ALL TO relay_api
  USING (workspace_id = current_setting('relay.workspace_id', true))
  WITH CHECK (workspace_id = current_setting('relay.workspace_id', true));

-- The occurrence a scheduled run fired for; null for every other run.
ALTER TABLE runs ADD COLUMN scheduled_for timestamptz;
-- At most one run per occurrence (the drill checks the same key). Partial, so it holds only
-- scheduled runs. On a large table build it first with CREATE INDEX CONCURRENTLY (RUNBOOK
-- "Indexes on a large table"); IF NOT EXISTS then skips it.
CREATE UNIQUE INDEX IF NOT EXISTS runs_schedule_occurrence_key
  ON runs (workspace_id, workflow_id, scheduled_for) WHERE scheduled_for IS NOT NULL;

-- trigger_type gains 'schedule'. The migration runs in one transaction, so the ACCESS EXCLUSIVE
-- lock the ADD COLUMN took is held to commit and both VALIDATEs scan runs under it: NOT VALID
-- here only keeps each step explicit. That is fine at this size, as 0013's approvals check is;
-- on a large runs table follow RUNBOOK "Indexes on a large table" first, and expect writes to
-- runs to wait for the two scans.
ALTER TABLE runs DROP CONSTRAINT runs_trigger_type_check;
ALTER TABLE runs ADD CONSTRAINT runs_trigger_type_check
  CHECK (trigger_type IN ('manual', 'webhook', 'schedule')) NOT VALID;
ALTER TABLE runs VALIDATE CONSTRAINT runs_trigger_type_check;
ALTER TABLE runs ADD CONSTRAINT runs_scheduled_for_check
  CHECK ((trigger_type = 'schedule') = (scheduled_for IS NOT NULL)) NOT VALID;
ALTER TABLE runs VALIDATE CONSTRAINT runs_scheduled_for_check;
