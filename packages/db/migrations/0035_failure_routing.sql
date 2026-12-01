-- Up Migration
-- Failure routing (REQ-238, D-510..D-512). A workflow may name an `on_failure` workflow; when a
-- run of it fails, the change feed's failure router starts the handler's serving version as a
-- run with trigger_type 'on_failure', and failure_of names the failed run. A unique index makes a
-- second handler run for one failed run impossible, so the router is exactly once across
-- restarts and api replicas.
SET lock_timeout = '5s';

ALTER TABLE runs ADD COLUMN failure_of text;
-- Same workspace as the failed run. Purge may delete that run first (a handler doesn't hold it,
-- D-513), so the reference clears rather than blocks, as rerun_of does (0026). NOT VALID: every
-- existing row is NULL, so there is nothing to scan under the migration's lock.
ALTER TABLE runs ADD CONSTRAINT runs_failure_of_fkey FOREIGN KEY (failure_of, workspace_id)
  REFERENCES runs (id, workspace_id) ON DELETE SET NULL (failure_of) NOT VALID;
-- Only a handler run names a failed run. Not the reverse: a purge clears failure_of on a
-- handler run whose failed run it deleted, and that run is still an 'on_failure' run.
ALTER TABLE runs ADD CONSTRAINT runs_failure_of_check
  CHECK (failure_of IS NULL OR (trigger_type = 'on_failure' AND failure_of <> id)) NOT VALID;
-- At most one handler run per failed run, and the FK's lookup when a failed run is purged.
-- Partial, so only handler runs have an entry. On a large table build it
-- first with CREATE INDEX CONCURRENTLY (RUNBOOK "Indexes on a large table"); IF NOT EXISTS
-- then skips it.
CREATE UNIQUE INDEX IF NOT EXISTS runs_failure_of_key
  ON runs (workspace_id, failure_of) WHERE failure_of IS NOT NULL;

-- trigger_type gains 'on_failure'. As in 0023, the ACCESS EXCLUSIVE lock the ADD COLUMN took is
-- held to commit and the VALIDATE scans runs under it: fine at this size; on a large runs table
-- follow RUNBOOK "Indexes on a large table" first, and expect writes to runs to wait for the scan.
ALTER TABLE runs DROP CONSTRAINT runs_trigger_type_check;
ALTER TABLE runs ADD CONSTRAINT runs_trigger_type_check
  CHECK (trigger_type IN ('manual', 'webhook', 'schedule', 'on_failure')) NOT VALID;
ALTER TABLE runs VALIDATE CONSTRAINT runs_trigger_type_check;
