-- Up Migration
SET LOCAL lock_timeout = '5s';
SET LOCAL search_path = pg_catalog;
SET LOCAL quote_all_identifiers = off;

-- On a large request log, prebuild concurrently after 0015 (RUNBOOK).
-- Avoid the table's Share lock when a prebuild is present.
DO $$
BEGIN
  IF to_regclass('prism.requests_workspace_created') IS NULL THEN
    CREATE INDEX IF NOT EXISTS requests_workspace_created ON prism.requests
      ((coalesce(workspace_id, 'ws_default')), created_at DESC, id DESC);
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_index
    WHERE indexrelid = to_regclass('prism.requests_workspace_created')
      AND indisvalid
      AND pg_get_indexdef(indexrelid) =
        'CREATE INDEX requests_workspace_created ON prism.requests USING btree '
        '(COALESCE(workspace_id, ''ws_default''::text), created_at DESC, id DESC)'
  ) THEN
    RAISE EXCEPTION 'Prism index requests_workspace_created is missing, invalid or has an unexpected definition (RUNBOOK "Indexes on a large table")';
  END IF;
END
$$;
