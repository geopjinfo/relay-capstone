-- Up Migration
-- REQ-385, D-1760. Validates 0105's check (SHARE UPDATE EXCLUSIVE: claims and checkpoints go on)
-- before the index build, then the partial index the cap count, the batched release and the
-- startup check walk. Live held jobs are few, so the index stays small; a cancelled held run's
-- `done` job drops out of it.
SET lock_timeout = '5s';

ALTER TABLE jobs VALIDATE CONSTRAINT jobs_intake_hold_check;

-- On a large table, prebuild this exact index with CREATE INDEX CONCURRENTLY outside the
-- transactional migration runner (RUNBOOK "Indexes on a large table"); IF NOT EXISTS then skips it.
CREATE INDEX IF NOT EXISTS jobs_intake_held_idx ON jobs (workspace_id, run_id)
  WHERE intake_held_at IS NOT NULL AND state = 'parked';
-- A failed concurrent prebuild leaves an invalid index under this name, which IF NOT EXISTS
-- would skip: refuse to finish until it is valid and the expected shape.
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_index i
    WHERE i.indexrelid = to_regclass('jobs_intake_held_idx')
      AND i.indrelid = to_regclass('jobs')
      AND i.indisvalid
      AND NOT i.indisunique
      AND pg_get_indexdef(i.indexrelid) LIKE '%ON %jobs USING btree (workspace_id, run_id) WHERE ((intake_held_at IS NOT NULL) AND (state = ''parked''%'
  ) THEN
    RAISE EXCEPTION 'jobs_intake_held_idx is missing, invalid or not the expected definition; drop it and rebuild it (RUNBOOK "Indexes on a large table")';
  END IF;
END
$$;
