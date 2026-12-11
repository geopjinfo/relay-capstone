-- Up Migration
-- REQ-781 part two, third slice (D-2703). The operator pages an org's support-grant history past
-- the 100 that `relay_operator_grant_history` (0188) answers. Like it, a definer function, since
-- the operator belongs to no org and `support_grants` is held to the transaction's org. The 0188
-- function stays, so an api still running the old build keeps working during a deploy. New
-- function only: no table is touched.
SET lock_timeout = '5s';

DO $$
BEGIN
  -- The org's grants newest first, after the cursor grant when one is given, at most 101 (a
  -- page and one more). The cursor is placed by its own created_at read here, so no precision is
  -- lost on a round trip through the api. A cursor that names no grant of this org is refused,
  -- with the same answer whether the grant is another org's or doesn't exist.
  EXECUTE format($f$
    CREATE FUNCTION relay_operator_grant_page(p_org_id text, p_after text, p_limit integer)
      RETURNS TABLE (grant_id text, granted_by text, created_at timestamptz,
                     expires_at timestamptz, revoked_at timestamptz, state text)
      LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, %I, pg_temp
    AS $body$
    DECLARE
      v_after_at timestamptz;
    BEGIN
      IF p_after IS NOT NULL THEN
        SELECT g.created_at INTO v_after_at
          FROM support_grants g WHERE g.org_id = p_org_id AND g.id = p_after;
        IF NOT FOUND THEN
          RAISE EXCEPTION 'unknown support grant cursor' USING ERRCODE = 'invalid_parameter_value';
        END IF;
      END IF;
      -- Same order and state as 0188; the row comparison keeps ties on created_at in id order.
      RETURN QUERY
        SELECT g.id, g.granted_by, g.created_at, g.expires_at, g.revoked_at,
               CASE WHEN g.revoked_at IS NOT NULL THEN 'revoked'
                    WHEN g.expires_at > now() THEN 'active'
                    ELSE 'expired' END
          FROM support_grants g
         WHERE g.org_id = p_org_id
           AND (p_after IS NULL OR (g.created_at, g.id) < (v_after_at, p_after))
         ORDER BY g.created_at DESC, g.id DESC
         LIMIT least(greatest(p_limit, 1), 101);
    END
    $body$
  $f$, current_schema());
END
$$;
REVOKE ALL ON FUNCTION relay_operator_grant_page(text, text, integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION relay_operator_grant_page(text, text, integer) TO relay_api;
