-- Up Migration
-- Workspace row-level security (REQ-219, D-287), defence in depth behind the repositories'
-- own workspace filters (REQ-210). Every api transaction sets `relay.workspace_id` with
-- set_config(..., true), so it lasts only until COMMIT or ROLLBACK; a RESTRICTIVE policy then
-- holds `relay_api` to that workspace's rows on every tenant table. With the setting missing,
-- the api sees no rows and can write none. The worker drains every workspace's queue and purge
-- deletes across workspaces, so neither is held to one. The owner, which migrates and which the
-- graded stack connects as, bypasses RLS (no FORCE), so graded behaviour is unchanged.
SET lock_timeout = '5s';

-- A permissive policy lets the role reach the table at all; the restrictive one is ANDed with
-- every permissive policy, so it can't be widened by adding another (D-285).
ALTER TABLE workflows ENABLE ROW LEVEL SECURITY;
CREATE POLICY workflows_api ON workflows FOR ALL TO relay_api USING (true) WITH CHECK (true);
CREATE POLICY workflows_api_workspace ON workflows AS RESTRICTIVE FOR ALL TO relay_api
  USING (workspace_id = current_setting('relay.workspace_id', true))
  WITH CHECK (workspace_id = current_setting('relay.workspace_id', true));
CREATE POLICY workflows_worker ON workflows FOR SELECT TO relay_worker USING (true);

ALTER TABLE runs ENABLE ROW LEVEL SECURITY;
CREATE POLICY runs_api ON runs FOR ALL TO relay_api USING (true) WITH CHECK (true);
CREATE POLICY runs_api_workspace ON runs AS RESTRICTIVE FOR ALL TO relay_api
  USING (workspace_id = current_setting('relay.workspace_id', true))
  WITH CHECK (workspace_id = current_setting('relay.workspace_id', true));
CREATE POLICY runs_worker ON runs FOR ALL TO relay_worker USING (true) WITH CHECK (true);
CREATE POLICY runs_purge ON runs FOR ALL TO relay_purge USING (true);

ALTER TABLE steps ENABLE ROW LEVEL SECURITY;
CREATE POLICY steps_api ON steps FOR ALL TO relay_api USING (true) WITH CHECK (true);
CREATE POLICY steps_api_workspace ON steps AS RESTRICTIVE FOR ALL TO relay_api
  USING (workspace_id = current_setting('relay.workspace_id', true))
  WITH CHECK (workspace_id = current_setting('relay.workspace_id', true));
CREATE POLICY steps_worker ON steps FOR ALL TO relay_worker USING (true) WITH CHECK (true);
CREATE POLICY steps_purge ON steps FOR ALL TO relay_purge USING (true);

ALTER TABLE jobs ENABLE ROW LEVEL SECURITY;
CREATE POLICY jobs_api ON jobs FOR ALL TO relay_api USING (true) WITH CHECK (true);
CREATE POLICY jobs_api_workspace ON jobs AS RESTRICTIVE FOR ALL TO relay_api
  USING (workspace_id = current_setting('relay.workspace_id', true))
  WITH CHECK (workspace_id = current_setting('relay.workspace_id', true));
CREATE POLICY jobs_worker ON jobs FOR ALL TO relay_worker USING (true) WITH CHECK (true);
CREATE POLICY jobs_purge ON jobs FOR ALL TO relay_purge USING (true);

-- Approvals already has RLS and a policy per role (0005); only the api's workspace rule is new.
-- The worker's policies stay as they are, so it still inserts only pending gates.
CREATE POLICY approvals_api_workspace ON approvals AS RESTRICTIVE FOR ALL TO relay_api
  USING (workspace_id = current_setting('relay.workspace_id', true))
  WITH CHECK (workspace_id = current_setting('relay.workspace_id', true));

ALTER TABLE projects ENABLE ROW LEVEL SECURITY;
CREATE POLICY projects_api ON projects FOR ALL TO relay_api USING (true) WITH CHECK (true);
CREATE POLICY projects_api_workspace ON projects AS RESTRICTIVE FOR ALL TO relay_api
  USING (workspace_id = current_setting('relay.workspace_id', true))
  WITH CHECK (workspace_id = current_setting('relay.workspace_id', true));

ALTER TABLE api_keys ENABLE ROW LEVEL SECURITY;
CREATE POLICY api_keys_api ON api_keys FOR ALL TO relay_api USING (true) WITH CHECK (true);
CREATE POLICY api_keys_api_workspace ON api_keys AS RESTRICTIVE FOR ALL TO relay_api
  USING (workspace_id = current_setting('relay.workspace_id', true))
  WITH CHECK (workspace_id = current_setting('relay.workspace_id', true));

-- The two key calls that run before the api knows the caller's workspace: the key decides it.
-- Each is owned by the migrating owner and does exactly one thing, so RLS stays on for every
-- other api query on api_keys. search_path is pinned with pg_temp last, so a caller's temporary
-- table can't stand in for api_keys, as a SECURITY DEFINER function needs.
DO $$
BEGIN
  EXECUTE format($f$
    CREATE FUNCTION relay_api_key_lookup(p_secret_sha256 bytea) RETURNS SETOF api_keys
      LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, %I, pg_temp
    AS $body$
      SELECT * FROM api_keys
      WHERE secret_sha256 = p_secret_sha256
        AND revoked_at IS NULL
        AND (expires_at IS NULL OR expires_at > now())
    $body$
  $f$, current_schema());
  EXECUTE format($f$
    CREATE FUNCTION relay_api_key_touch(p_id text, p_debounce_seconds double precision) RETURNS boolean
      LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, %I, pg_temp
    AS $body$
      WITH touched AS (
        UPDATE api_keys SET last_used_at = now()
        WHERE id = p_id
          AND (last_used_at IS NULL
               OR last_used_at < now() - make_interval(secs => p_debounce_seconds))
        RETURNING 1
      )
      SELECT EXISTS (SELECT 1 FROM touched)
    $body$
  $f$, current_schema());
END
$$;
REVOKE ALL ON FUNCTION relay_api_key_lookup(bytea) FROM PUBLIC;
REVOKE ALL ON FUNCTION relay_api_key_touch(text, double precision) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION relay_api_key_lookup(bytea) TO relay_api;
GRANT EXECUTE ON FUNCTION relay_api_key_touch(text, double precision) TO relay_api;
