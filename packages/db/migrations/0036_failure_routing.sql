-- Up Migration
-- Failure routing (REQ-238, D-510..D-512). A workflow may name an `on_failure` workflow; when a
-- run of it fails, the change feed's failure router starts the handler's serving version as a
-- run with trigger_type 'on_failure', and failure_of names the failed run. A unique index makes a
-- second handler run for one failed run impossible, so the router is exactly once across
-- restarts and api replicas.
SET lock_timeout = '5s';

ALTER TABLE runs ADD COLUMN failure_of text;
-- The handler retains the source id even if the source run is purged.
-- Only on_failure runs may claim a source. A handler re-run is on_failure with no claim (D-637).
ALTER TABLE runs ADD CONSTRAINT runs_failure_of_check
  CHECK (failure_of IS NULL OR trigger_type = 'on_failure') NOT VALID;
-- At most one handler run per failed run in a workspace.
-- Partial, so only handler runs have an entry. The column is new in this migration, so the index
-- can't be prebuilt, but it is empty at this point and the build is a scan of runs under the lock
-- already held. RUNBOOK "Indexes on a large table" covers a large runs table.
CREATE UNIQUE INDEX IF NOT EXISTS runs_failure_of_key
  ON runs (workspace_id, failure_of) WHERE failure_of IS NOT NULL;

-- trigger_type gains 'on_failure'. As in 0023, the ACCESS EXCLUSIVE lock the ADD COLUMN took is
-- held to commit and the VALIDATE scans runs under it, so reads and writes of runs wait for the
-- scans. Fine at this size; for a large runs table see RUNBOOK "Indexes on a large table".
ALTER TABLE runs DROP CONSTRAINT runs_trigger_type_check;
ALTER TABLE runs ADD CONSTRAINT runs_trigger_type_check
  CHECK (trigger_type IN ('manual', 'webhook', 'schedule', 'on_failure')) NOT VALID;
ALTER TABLE runs VALIDATE CONSTRAINT runs_trigger_type_check;
ALTER TABLE runs VALIDATE CONSTRAINT runs_failure_of_check;
