-- Up Migration
-- REQ-730 part 3b (D-2143). An archived workspace takes no new work: its API keys stop matching,
-- its webhooks read as unknown and multi mode's loops that start work or tell people (schedules,
-- reminders, digests) skip it. Sessions are refused by
-- the api's membership read, which joins the workspace row. Runs already queued finish, and the
-- other per-workspace loops (retention, approval expiry, child runs) keep visiting it so nothing
-- in flight is left half done. Restoring the workspace brings all of it back unchanged.
SET lock_timeout = '5s';

DO $$
BEGIN
  EXECUTE format($f$
    CREATE OR REPLACE FUNCTION relay_api_key_lookup(p_secret_sha256 bytea) RETURNS SETOF api_keys
      LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, %I, pg_temp
    AS $body$
      SELECT k.* FROM api_keys k
      WHERE k.secret_sha256 = p_secret_sha256
        AND k.revoked_at IS NULL
        AND (k.expires_at IS NULL OR k.expires_at > now())
        AND EXISTS (
          SELECT 1 FROM workspaces w WHERE w.id = k.workspace_id AND w.archived_at IS NULL)
    $body$
  $f$, current_schema());

  EXECUTE format($f$
    CREATE OR REPLACE FUNCTION relay_workflow_workspace(p_workflow_id text) RETURNS text
      LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, %I, pg_temp
    AS $body$
      SELECT f.workspace_id FROM workflows f
        JOIN workspaces w ON w.id = f.workspace_id
       WHERE f.id = p_workflow_id AND w.archived_at IS NULL
    $body$
  $f$, current_schema());

  -- The list those loops visit: every workspace that isn't archived.
  EXECUTE format($f$
    CREATE FUNCTION relay_active_workspace_ids() RETURNS SETOF text
      LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, %I, pg_temp
    AS $body$
      SELECT id FROM workspaces WHERE archived_at IS NULL ORDER BY id
    $body$
  $f$, current_schema());

  -- The worker can't read workspaces (no grant, and its policies are the api's), so its eval
  -- schedule claim asks for the archived ids through this owner's function.
  EXECUTE format($f$
    CREATE FUNCTION relay_archived_workspace_ids() RETURNS SETOF text
      LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, %I, pg_temp
    AS $body$
      SELECT id FROM workspaces WHERE archived_at IS NOT NULL
    $body$
  $f$, current_schema());
END
$$;
REVOKE ALL ON FUNCTION relay_archived_workspace_ids() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION relay_archived_workspace_ids() TO relay_worker;
REVOKE ALL ON FUNCTION relay_active_workspace_ids() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION relay_active_workspace_ids() TO relay_api;
