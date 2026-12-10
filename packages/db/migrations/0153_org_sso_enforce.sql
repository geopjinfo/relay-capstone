-- Up Migration
-- REQ-736 part three (D-2215). An org says whether its provider's ID tokens show MFA (`amr`) or
-- the provider enforces it without saying so (`idp`, Google Workspace), and enforcement starts to
-- mean something: someone whose email is in an enforcing org's verified domain signs in only
-- through that org's provider. The sign-in functions return both, and one new function answers
-- "does an org enforce SSO for this email" for password sign-in. Locks as 0151 and 0152.
SET lock_timeout = '5s';

ALTER TABLE org_sso
  ADD COLUMN mfa text NOT NULL DEFAULT 'amr' CHECK (mfa IN ('amr', 'idp'));

DROP FUNCTION relay_org_sso(text, text);
DROP FUNCTION relay_put_org_sso(text, text, text, text, bytea, text, text);
DROP FUNCTION relay_sso_provider(text);

DO $$
BEGIN
  -- The org's SSO settings without the secret, for its owners and admins; no row otherwise.
  EXECUTE format($f$
    CREATE FUNCTION relay_org_sso(p_user text, p_org_id text)
      RETURNS TABLE (issuer text, client_id text, join_role text, mfa text, enforced boolean,
                     updated_at timestamptz)
      LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, %I, pg_temp
    AS $body$
      SELECT s.issuer, s.client_id, s.join_role, s.mfa, s.enforced, s.updated_at
        FROM org_sso s
        JOIN org_memberships om ON om.org_id = s.org_id AND om.user_id = p_user
         AND om.role IN ('owner', 'admin')
       WHERE s.org_id = p_org_id
    $body$
  $f$, current_schema());

  -- As 0151's, with the MFA setting. 'done', 'denied' or 'secret_required'.
  EXECUTE format($f$
    CREATE FUNCTION relay_put_org_sso(
      p_user text, p_org_id text, p_issuer text, p_client_id text, p_secret bytea,
      p_kek text, p_join_role text, p_mfa text
    ) RETURNS text
      LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, %I, pg_temp
    AS $body$
    BEGIN
      IF relay_org_role_locked(p_user, p_org_id) IS DISTINCT FROM 'owner' THEN
        RETURN 'denied';
      END IF;
      IF p_secret IS NULL THEN
        UPDATE org_sso
           SET issuer = p_issuer, client_id = p_client_id, join_role = p_join_role, mfa = p_mfa,
               updated_at = now(), updated_by = p_user
         WHERE org_id = p_org_id;
        RETURN CASE WHEN FOUND THEN 'done' ELSE 'secret_required' END;
      END IF;
      INSERT INTO org_sso (org_id, issuer, client_id, client_secret_sealed, client_secret_kek,
                           join_role, mfa, updated_by)
      VALUES (p_org_id, p_issuer, p_client_id, p_secret, p_kek, p_join_role, p_mfa, p_user)
      ON CONFLICT (org_id) DO UPDATE
        SET issuer = EXCLUDED.issuer, client_id = EXCLUDED.client_id,
            client_secret_sealed = EXCLUDED.client_secret_sealed,
            client_secret_kek = EXCLUDED.client_secret_kek, join_role = EXCLUDED.join_role,
            mfa = EXCLUDED.mfa, updated_at = now(), updated_by = p_user;
      RETURN 'done';
    END
    $body$
  $f$, current_schema());

  -- The provider a sign-in uses, secret sealed, with its MFA setting and whether it's enforced.
  EXECUTE format($f$
    CREATE FUNCTION relay_sso_provider(p_org_id text)
      RETURNS TABLE (issuer text, client_id text, client_secret_sealed bytea,
                     client_secret_kek text, mfa text, enforced boolean)
      LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, %I, pg_temp
    AS $body$
      SELECT s.issuer, s.client_id, s.client_secret_sealed, s.client_secret_kek, s.mfa,
             s.enforced
        FROM org_sso s
       WHERE s.org_id = p_org_id
    $body$
  $f$, current_schema());

  -- The org that enforces SSO for this email's domain (after the last @, as the api reads it),
  -- if any. Read without locks: a password sign-in racing the owner turning enforcement on is as
  -- if it came a moment earlier.
  EXECUTE format($f$
    CREATE FUNCTION relay_sso_enforced_org(p_email text) RETURNS text
      LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, %I, pg_temp
    AS $body$
      SELECT d.org_id
        FROM org_domains d
        JOIN org_sso s ON s.org_id = d.org_id AND s.enforced
       WHERE d.domain = substring(lower(btrim(p_email)) FROM '@([^@]*)$')
         AND d.verified_at IS NOT NULL
    $body$
  $f$, current_schema());
END
$$;
REVOKE ALL ON FUNCTION relay_org_sso(text, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION relay_put_org_sso(text, text, text, text, bytea, text, text, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION relay_sso_provider(text) FROM PUBLIC;
REVOKE ALL ON FUNCTION relay_sso_enforced_org(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION relay_org_sso(text, text) TO relay_api;
GRANT EXECUTE ON FUNCTION relay_put_org_sso(text, text, text, text, bytea, text, text, text) TO relay_api;
GRANT EXECUTE ON FUNCTION relay_sso_provider(text) TO relay_api;
GRANT EXECUTE ON FUNCTION relay_sso_enforced_org(text) TO relay_api;
