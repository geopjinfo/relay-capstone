-- Up Migration
-- REQ-376, D-2911 (#769). The AI step health window and the run list's workflow filter order a
-- workflow's runs by (created_at DESC, id DESC); runs_workflow_created_idx lacks the id tiebreak,
-- so a mid-size workflow planned a bitmap scan and a full sort instead of stopping at the LIMIT.
-- Index only: no row or column changes, and runs_workflow_created_idx stays.
SET lock_timeout = '5s';

-- On a large table, prebuild this exact index with CREATE INDEX CONCURRENTLY outside the
-- transactional migration runner (RUNBOOK "Indexes on a large table"); IF NOT EXISTS then skips it.
CREATE INDEX IF NOT EXISTS runs_workflow_created_id_idx
  ON runs (workflow_id, created_at DESC, id DESC);
-- A failed concurrent prebuild leaves an invalid index under this name, which IF NOT EXISTS
-- would skip: refuse to finish until it is valid and the expected shape.
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_index i
    WHERE i.indexrelid = to_regclass('runs_workflow_created_id_idx')
      AND i.indrelid = to_regclass('runs')
      AND i.indisvalid
      AND NOT i.indisunique
      AND pg_get_indexdef(i.indexrelid) LIKE '%ON %runs USING btree (workflow_id, created_at DESC, id DESC)'
  ) THEN
    RAISE EXCEPTION 'runs_workflow_created_id_idx is missing, invalid or not the expected definition; drop it and rebuild it (RUNBOOK "Indexes on a large table")';
  END IF;
END
$$;
