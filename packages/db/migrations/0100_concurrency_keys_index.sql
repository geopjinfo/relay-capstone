-- Up Migration
-- REQ-264. The scan that validates 0099's check, then the index the keyed claim reads, in a
-- separate transaction from 0099 so the columns exist when an operator prebuilds the index.
SET lock_timeout = '5s';

-- First, under SHARE UPDATE EXCLUSIVE, so claims keep running through the scan. The index below
-- takes SHARE, which blocks claims until this transaction commits.
ALTER TABLE jobs VALIDATE CONSTRAINT jobs_concurrency_check;

-- The keyed claim counts each key's leased jobs here, and recounts one key under its lock. run_id
-- and the limit are included so both counts can read the index alone. On a large table, prebuild
-- this exact index with CREATE INDEX CONCURRENTLY outside the transactional migration runner after 0099 and before this
-- one (RUNBOOK "Indexes on a large table"): built here, the scan blocks claims until it finishes.
CREATE INDEX IF NOT EXISTS jobs_concurrency_leased_idx
  ON jobs (workspace_id, concurrency_key) INCLUDE (run_id, concurrency_limit)
  WHERE state = 'leased' AND concurrency_key IS NOT NULL;
-- A failed concurrent prebuild leaves an invalid index under this name, which IF NOT EXISTS
-- would keep.
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_index i
    WHERE i.indexrelid = to_regclass('jobs_concurrency_leased_idx')
      AND i.indrelid = to_regclass('jobs')
      AND i.indisvalid
      AND NOT i.indisunique
      AND pg_get_indexdef(i.indexrelid) LIKE '%ON %jobs USING btree (workspace_id, concurrency_key) INCLUDE (run_id, concurrency_limit) WHERE ((state = ''leased''%concurrency_key IS NOT NULL%'
  ) THEN
    RAISE EXCEPTION 'jobs_concurrency_leased_idx is missing, invalid or not the expected definition; drop it and rebuild it (RUNBOOK "Indexes on a large table")';
  END IF;
END
$$;
