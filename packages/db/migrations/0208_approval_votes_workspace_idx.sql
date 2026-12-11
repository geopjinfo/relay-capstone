-- Up Migration
-- REQ-287, D-2686 (#380). approval_votes is filtered by workspace_id (its restrictive RLS policy,
-- the workspaces foreign key) but only indexed by (approval_id, user_id), so a workspace-wide read
-- or a workspace delete scans every vote. Index only: no row or column changes.
SET lock_timeout = '5s';

-- On a large table, prebuild this exact index with CREATE INDEX CONCURRENTLY outside the
-- transactional migration runner (RUNBOOK "Indexes on a large table"); IF NOT EXISTS then skips it.
CREATE INDEX IF NOT EXISTS approval_votes_workspace_id_idx ON approval_votes (workspace_id);
-- A failed concurrent prebuild leaves an invalid index under this name, which IF NOT EXISTS
-- would skip: refuse to finish until it is valid and the expected shape.
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_index i
    WHERE i.indexrelid = to_regclass('approval_votes_workspace_id_idx')
      AND i.indrelid = to_regclass('approval_votes')
      AND i.indisvalid
      AND NOT i.indisunique
      AND pg_get_indexdef(i.indexrelid) LIKE '%ON %approval_votes USING btree (workspace_id)'
  ) THEN
    RAISE EXCEPTION 'approval_votes_workspace_id_idx is missing, invalid or not the expected definition; drop it and rebuild it (RUNBOOK "Indexes on a large table")';
  END IF;
END
$$;
