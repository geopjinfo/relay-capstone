-- Up Migration
-- REQ-713 part two. Slack and Teams approval presses, sample capture URLs and invite acceptance
-- arrive with no workspace in the request. Each lookup returns only the workspace id of the one
-- row named, as 0131's workflow lookup does, so RLS stays on for every other api query. Null
-- when nothing matches, or when a token hash matches in more than one workspace.
SET lock_timeout = '5s';

DO $$
BEGIN
  EXECUTE format($f$
    CREATE FUNCTION relay_run_workspace(p_run_id text) RETURNS text
      LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, %I, pg_temp
    AS $body$
      SELECT workspace_id FROM runs WHERE id = p_run_id
    $body$
  $f$, current_schema());
  EXECUTE format($f$
    CREATE FUNCTION relay_capture_workspace(p_token_hash bytea) RETURNS text
      LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, %I, pg_temp
    AS $body$
      SELECT workspace_id FROM sample_captures WHERE token_hash = p_token_hash
    $body$
  $f$, current_schema());
  EXECUTE format($f$
    CREATE FUNCTION relay_invite_workspace(p_token_sha256 bytea) RETURNS text
      LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, %I, pg_temp
    AS $body$
      SELECT CASE WHEN count(*) = 1 THEN min(workspace_id) END
        FROM workspace_invites WHERE token_sha256 = p_token_sha256
    $body$
  $f$, current_schema());
END
$$;
REVOKE ALL ON FUNCTION relay_run_workspace(text) FROM PUBLIC;
REVOKE ALL ON FUNCTION relay_capture_workspace(bytea) FROM PUBLIC;
REVOKE ALL ON FUNCTION relay_invite_workspace(bytea) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION relay_run_workspace(text) TO relay_api;
GRANT EXECUTE ON FUNCTION relay_capture_workspace(bytea) TO relay_api;
GRANT EXECUTE ON FUNCTION relay_invite_workspace(bytea) TO relay_api;
