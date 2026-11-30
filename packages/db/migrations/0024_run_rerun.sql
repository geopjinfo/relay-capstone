-- Up Migration
-- Re-run as a new run (REQ-230, D-326). A re-run is an ordinary queued run with its own id, so
-- every step key and approval is new and the run it came from never reopens; rerun_of names
-- that run. Purge may delete the original first, so the reference clears rather than blocks.
SET lock_timeout = '5s';

ALTER TABLE runs ADD COLUMN rerun_of text;
-- Same workspace as the run it re-runs; only rerun_of is cleared when that run is purged.
ALTER TABLE runs ADD CONSTRAINT runs_rerun_of_fkey FOREIGN KEY (rerun_of, workspace_id)
  REFERENCES runs (id, workspace_id) ON DELETE SET NULL (rerun_of);
ALTER TABLE runs ADD CONSTRAINT runs_rerun_of_not_self CHECK (rerun_of IS DISTINCT FROM id);
-- For the purge's FK check and "re-runs of this run"; only re-runs have an entry.
CREATE INDEX IF NOT EXISTS runs_rerun_of_idx ON runs (rerun_of) WHERE rerun_of IS NOT NULL;
