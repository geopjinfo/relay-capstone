-- Up Migration
-- Concurrency keys (REQ-264, D-1694, D-1695). A job may carry the key its run started under and
-- the key's limit; the keyed claim lets at most `limit` jobs of a (workspace, key) hold a lease.
-- Both columns are null on every job without a key, which is every job unless
-- RELAY_CONCURRENCY_KEYS is on. Nullable with no default, so adding them rewrites nothing.
SET lock_timeout = '5s';

ALTER TABLE jobs ADD COLUMN concurrency_key text,
                 ADD COLUMN concurrency_limit integer;
-- NOT VALID: the scan of existing rows runs in the next migration under a weaker lock.
ALTER TABLE jobs ADD CONSTRAINT jobs_concurrency_check CHECK (
  (concurrency_key IS NULL AND concurrency_limit IS NULL)
  -- Both IS NOT NULL tests are needed: a CHECK passes on NULL, and NULL BETWEEN gives NULL.
  OR (concurrency_key IS NOT NULL AND concurrency_limit IS NOT NULL
      AND char_length(concurrency_key) <= 200 AND concurrency_limit BETWEEN 1 AND 1000)
) NOT VALID;

-- The keyed claim counts each key's leased jobs here, and recounts one key under its lock. run_id
-- and the limit are included so both counts can read the index alone. On a large table, prebuild this exact index with
-- CREATE INDEX CONCURRENTLY outside the transactional migration runner (RUNBOOK "Indexes on a
-- large table"), since this build scans the whole table while the ALTER above holds its lock.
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
