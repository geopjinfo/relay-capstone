-- Up Migration
-- REQ-715. Multi mode's background loops run once per workspace, but the api role sees only the
-- workspace its transaction names. This owner's function returns the ids and nothing else, as
-- 0131's workflow lookup does, so the loops can visit each one in turn.
SET lock_timeout = '5s';

DO $$
BEGIN
  EXECUTE format($f$
    CREATE FUNCTION relay_workspace_ids() RETURNS SETOF text
      LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, %I, pg_temp
    AS $body$
      SELECT id FROM workspaces ORDER BY id
    $body$
  $f$, current_schema());
END
$$;
REVOKE ALL ON FUNCTION relay_workspace_ids() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION relay_workspace_ids() TO relay_api;
