-- Up Migration
-- REQ-781 part two, second slice (D-2340). The operator sees an org's support-grant history and,
-- on the org list, which orgs have a grant active now. `support_grants` is held to the
-- transaction workspace's org and the operator belongs to no org, so both reads go through
-- definer functions, as `relay_operator_active_grant` (0185) does. New functions only: no table
-- is touched.
SET lock_timeout = '5s';

DO $$
BEGIN
  -- The org's grants, newest first, at most 100: who granted each, when, and its state on the
  -- database clock, the one the active-grant reads use. Never the revoker, a token or a secret.
  EXECUTE format($f$
    CREATE FUNCTION relay_operator_grant_history(p_org_id text, p_limit integer)
      RETURNS TABLE (grant_id text, granted_by text, created_at timestamptz,
                     expires_at timestamptz, revoked_at timestamptz, state text)
      LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, %I, pg_temp
    AS $body$
      SELECT g.id, g.granted_by, g.created_at, g.expires_at, g.revoked_at,
             CASE WHEN g.revoked_at IS NOT NULL THEN 'revoked'
                  WHEN g.expires_at > now() THEN 'active'
                  ELSE 'expired' END
        FROM support_grants g
       WHERE g.org_id = p_org_id
       ORDER BY g.created_at DESC, g.id DESC
       LIMIT least(greatest(p_limit, 1), 100)
    $body$
  $f$, current_schema());

  -- Which of the given orgs have an unrevoked, unexpired grant, for the list's badge; ids only.
  EXECUTE format($f$
    CREATE FUNCTION relay_operator_grant_active(p_org_ids text[])
      RETURNS TABLE (org_id text)
      LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, %I, pg_temp
    AS $body$
      SELECT DISTINCT g.org_id
        FROM support_grants g
       WHERE g.org_id = ANY (p_org_ids) AND g.revoked_at IS NULL AND g.expires_at > now()
    $body$
  $f$, current_schema());
END
$$;
REVOKE ALL ON FUNCTION relay_operator_grant_history(text, integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION relay_operator_grant_history(text, integer) TO relay_api;
REVOKE ALL ON FUNCTION relay_operator_grant_active(text[]) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION relay_operator_grant_active(text[]) TO relay_api;
