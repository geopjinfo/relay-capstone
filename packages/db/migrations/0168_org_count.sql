-- Up Migration
-- REQ-783. A single-mode api serves org_default alone, so it refuses to start once a second org
-- exists. The api's role sees only the org its transaction's workspace belongs to; this owner's
-- function returns the count and nothing else, as 0141's workspace list does. No table is locked.
SET lock_timeout = '5s';

DO $$
BEGIN
  EXECUTE format($f$
    CREATE FUNCTION relay_org_count() RETURNS bigint
      LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, %I, pg_temp
    AS $body$
      SELECT count(*) FROM organizations
    $body$
  $f$, current_schema());
END
$$;
REVOKE ALL ON FUNCTION relay_org_count() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION relay_org_count() TO relay_api;
