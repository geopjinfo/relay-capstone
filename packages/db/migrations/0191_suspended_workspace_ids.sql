-- Up Migration
-- REQ-780 (D-2268). In multi mode the eval claim passes over a suspended org's runs, as the job
-- claims do (0184). Eval runs carry no org, and the worker can't read workspaces, so it gets the
-- suspended orgs' workspace ids, and nothing else of them, through this definer function, read
-- once per claim. A new function only: no table is touched.
SET lock_timeout = '5s';

DO $$
BEGIN
  -- Never null: `r.workspace_id <> ALL (NULL)` would pass over every run.
  EXECUTE format($f$
    CREATE FUNCTION relay_suspended_workspace_ids()
      RETURNS text[]
      LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, %I, pg_temp
    AS $body$
      SELECT coalesce(array_agg(w.id ORDER BY w.id), '{}'::text[])
        FROM workspaces w
        JOIN org_suspensions s ON s.org_id = w.org_id
    $body$
  $f$, current_schema());
END
$$;
REVOKE ALL ON FUNCTION relay_suspended_workspace_ids() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION relay_suspended_workspace_ids() TO relay_worker;
