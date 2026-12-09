-- Up Migration
-- REQ-713 part one. A webhook has no session, so the api learns its workspace from the workflow
-- id before anything else runs. The function returns that one column and nothing else, so RLS
-- stays on for every other api query on workflows. Owned by the migrating owner, search_path
-- pinned with pg_temp last, as the D-287 key lookup does.
SET lock_timeout = '5s';

DO $$
BEGIN
  EXECUTE format($f$
    CREATE FUNCTION relay_workflow_workspace(p_workflow_id text) RETURNS text
      LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, %I, pg_temp
    AS $body$
      SELECT workspace_id FROM workflows WHERE id = p_workflow_id
    $body$
  $f$, current_schema());
END
$$;
REVOKE ALL ON FUNCTION relay_workflow_workspace(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION relay_workflow_workspace(text) TO relay_api;


-- Five tables took 'ws_default' as a column default when tenancy arrived (0003), so a write that
-- doesn't name the workspace (a job enqueued for a run, a step the worker records) lands in the
-- default workspace. The default now follows the transaction's workspace and falls back to
-- ws_default only where none is set, as for today's worker, so single mode writes the same rows.
-- A catalog-only change: no rewrite, the lock is held for the ALTER alone.
-- Engine lock order (D-037): jobs, approvals, runs, then the rest.
ALTER TABLE jobs ALTER COLUMN workspace_id
  SET DEFAULT COALESCE(NULLIF(current_setting('relay.workspace_id', true), ''), 'ws_default');
ALTER TABLE approvals ALTER COLUMN workspace_id
  SET DEFAULT COALESCE(NULLIF(current_setting('relay.workspace_id', true), ''), 'ws_default');
ALTER TABLE runs ALTER COLUMN workspace_id
  SET DEFAULT COALESCE(NULLIF(current_setting('relay.workspace_id', true), ''), 'ws_default');
ALTER TABLE steps ALTER COLUMN workspace_id
  SET DEFAULT COALESCE(NULLIF(current_setting('relay.workspace_id', true), ''), 'ws_default');
ALTER TABLE workflows ALTER COLUMN workspace_id
  SET DEFAULT COALESCE(NULLIF(current_setting('relay.workspace_id', true), ''), 'ws_default');
