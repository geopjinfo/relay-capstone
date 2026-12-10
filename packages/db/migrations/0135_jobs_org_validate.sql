-- Up Migration
-- REQ-741, contract. Fill org_id on jobs rows written before 0134, then validate. The UPDATE holds
-- each row's lock until this file commits: a claim skips those rows and a heartbeat on one waits.
-- Without a prebuilt index, the CREATE INDEX below takes a SHARE lock on jobs until commit and
-- every claim, heartbeat and enqueue waits: follow RUNBOOK "Backfills on a large table".
-- VALIDATE takes SHARE UPDATE EXCLUSIVE, so claims and checkpoints go on while it scans.
SET lock_timeout = '5s';

UPDATE jobs j SET org_id = w.org_id
  FROM workspaces w
 WHERE j.org_id IS NULL AND w.id = j.workspace_id;

ALTER TABLE jobs VALIDATE CONSTRAINT jobs_org_id_present;
ALTER TABLE jobs VALIDATE CONSTRAINT jobs_org_fk;

-- The fair claim's index: due ready jobs by org, oldest first. On a large table, prebuild this
-- exact index with CREATE INDEX CONCURRENTLY outside the transactional migration runner (RUNBOOK
-- "Indexes on a large table"); IF NOT EXISTS then skips it.
CREATE INDEX IF NOT EXISTS jobs_ready_org_run_at_idx ON jobs (org_id, run_at) WHERE state = 'ready';
-- A failed concurrent prebuild leaves an invalid index under this name, which IF NOT EXISTS
-- would skip: refuse to finish until it is valid and the expected shape.
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_index i
    WHERE i.indexrelid = to_regclass('jobs_ready_org_run_at_idx')
      AND i.indrelid = to_regclass('jobs')
      AND i.indisvalid
      AND NOT i.indisunique
      AND pg_get_indexdef(i.indexrelid) LIKE '%ON %jobs USING btree (org_id, run_at) WHERE (state = ''ready''%'
  ) THEN
    RAISE EXCEPTION 'jobs_ready_org_run_at_idx is missing, invalid or not the expected definition; drop it and rebuild it (RUNBOOK "Indexes on a large table")';
  END IF;
END
$$;
