-- Up Migration
-- REQ-781 part two (D-2267). The operator's org detail shows the org's active support grant.
-- `support_grants` is held to the transaction workspace's org and the operator belongs to no org,
-- and `relay_support_access` (0169) returns only the grant's id and expiry, so the detail reads
-- who granted it and when through this definer function, beside `relay_operator_orgs` in one
-- statement. A new function only: no table is touched.
SET lock_timeout = '5s';

DO $$
BEGIN
  -- The org's active grant with the latest expiry, as `relay_support_access` picks it; no row
  -- when none is active (none given, expired or revoked). Who granted it and when, never more.
  EXECUTE format($f$
    CREATE FUNCTION relay_operator_active_grant(p_org_id text)
      RETURNS TABLE (grant_id text, granted_by text, created_at timestamptz, expires_at timestamptz)
      LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, %I, pg_temp
    AS $body$
      SELECT g.id, g.granted_by, g.created_at, g.expires_at
        FROM support_grants g
       WHERE g.org_id = p_org_id AND g.revoked_at IS NULL AND g.expires_at > now()
       ORDER BY g.expires_at DESC, g.id
       LIMIT 1
    $body$
  $f$, current_schema());
END
$$;
REVOKE ALL ON FUNCTION relay_operator_active_grant(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION relay_operator_active_grant(text) TO relay_api;
