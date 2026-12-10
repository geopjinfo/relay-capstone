-- Up Migration
-- REQ-780 part two (D-2265, D-2266). In multi mode the worker's claim passes over a suspended
-- org's jobs, so it needs to know which orgs are suspended. It gets their ids only, through this
-- definer function, read once per claim statement: no grant on org_suspensions, so the reason and
-- who suspended the org stay with the api and the operator.
SET lock_timeout = '5s';

DO $$
BEGIN
  -- Never null: `j.org_id <> ALL (NULL)` would pass over every job.
  EXECUTE format($f$
    CREATE FUNCTION relay_suspended_org_ids()
      RETURNS text[]
      LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, %I, pg_temp
    AS $body$
      SELECT coalesce(array_agg(org_id ORDER BY org_id), '{}'::text[]) FROM org_suspensions
    $body$
  $f$, current_schema());
END
$$;
REVOKE ALL ON FUNCTION relay_suspended_org_ids() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION relay_suspended_org_ids() TO relay_worker;
