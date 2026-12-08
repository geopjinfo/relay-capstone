-- Up Migration
-- Intake hold (REQ-385, D-1699, sign-off D-1760). An operator holds a workflow's intake: new
-- runs are still accepted, but every run that never started waits with its job `parked` and
-- `intake_held_at` set until the hold is released. No claim statement reads parked jobs, so the
-- claim SQL is unchanged and the worker needs nothing.
SET lock_timeout = '5s';

ALTER TABLE jobs
  ADD COLUMN intake_held_at timestamptz,
  -- Set when a hold lets the job go; the queue TTL (REQ-234) restarts from it.
  ADD COLUMN intake_released_at timestamptz,
  -- A held job is parked, or done once its run is cancelled while held. NOT VALID so adding it
  -- doesn't scan jobs under this lock; 0110 validates it.
  ADD CONSTRAINT jobs_intake_hold_check
    CHECK (intake_held_at IS NULL OR state IN ('parked', 'done')) NOT VALID;

CREATE TABLE workflow_intake_holds (
  workspace_id text NOT NULL,
  workflow_id  text NOT NULL,
  held_at      timestamptz NOT NULL DEFAULT now(),
  held_by      text NOT NULL CHECK (char_length(held_by) BETWEEN 1 AND 200),
  reason       text CHECK (reason IS NULL OR char_length(reason) BETWEEN 1 AND 200),
  PRIMARY KEY (workspace_id, workflow_id),
  CONSTRAINT workflow_intake_holds_workflow_fk FOREIGN KEY (workflow_id, workspace_id)
    REFERENCES workflows (id, workspace_id) ON DELETE CASCADE
);

-- Only the api places and releases holds; the worker never reads them.
GRANT SELECT, INSERT, DELETE ON workflow_intake_holds TO relay_api;

ALTER TABLE workflow_intake_holds ENABLE ROW LEVEL SECURITY;
CREATE POLICY workflow_intake_holds_api ON workflow_intake_holds FOR ALL TO relay_api
  USING (true) WITH CHECK (true);
CREATE POLICY workflow_intake_holds_api_workspace ON workflow_intake_holds AS RESTRICTIVE
  FOR ALL TO relay_api
  USING (workspace_id = current_setting('relay.workspace_id', true))
  WITH CHECK (workspace_id = current_setting('relay.workspace_id', true));

-- The api's startup check (flag off in production) must see holds, and released runs not yet
-- started, in every workspace, which its
-- role can't under RLS: one owner function answers yes or no and nothing else.
DO $$
BEGIN
  EXECUTE format($f$
    CREATE FUNCTION relay_intake_holds_exist()
      RETURNS boolean
      LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, %I, pg_temp
    AS $body$
      SELECT EXISTS (SELECT 1 FROM workflow_intake_holds)
          OR EXISTS (SELECT 1 FROM jobs WHERE intake_held_at IS NOT NULL AND state = 'parked')
          -- Released but not yet started: only the flag-on TTL counts from the release.
          OR EXISTS (SELECT 1 FROM jobs WHERE state = 'ready' AND claims = 0
                                          AND intake_released_at IS NOT NULL)
    $body$
  $f$, current_schema());
END
$$;
REVOKE ALL ON FUNCTION relay_intake_holds_exist() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION relay_intake_holds_exist() TO relay_api;
