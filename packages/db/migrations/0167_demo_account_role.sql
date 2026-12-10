-- Up Migration
-- REQ-719, D-2196. The hosted trial's shared demo account signs in on a password alone only while
-- it holds no admin or owner role (REQ-652). In multi mode sign-in runs before any workspace is
-- named, and the api role sees only the named workspace's memberships, so this owner's function
-- answers that one question across every org and workspace and returns nothing else.
SET lock_timeout = '5s';

DO $$
BEGIN
  EXECUTE format($f$
    CREATE FUNCTION relay_password_only_allowed(p_user_id text) RETURNS boolean
      LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, %I, pg_temp
    AS $body$
      SELECT EXISTS (SELECT 1 FROM workspace_memberships WHERE user_id = p_user_id)
         AND NOT EXISTS (SELECT 1 FROM workspace_memberships
                          WHERE user_id = p_user_id AND role IN ('owner', 'admin'))
         AND NOT EXISTS (SELECT 1 FROM org_memberships
                          WHERE user_id = p_user_id AND role IN ('owner', 'admin'))
    $body$
  $f$, current_schema());
END
$$;
REVOKE ALL ON FUNCTION relay_password_only_allowed(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION relay_password_only_allowed(text) TO relay_api;
