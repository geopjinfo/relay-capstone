-- Up Migration
-- REQ-736 part four (D-2402). Enforced SSO keeps a way in when the provider fails: an org owner
-- whose own account can sign in without it (a password, an authenticator app, a verified email,
-- not disabled) is a break-glass owner and may still sign in with password and code. An org can
-- enforce SSO only while it has one. Locks as 0163: the caller's users row, then the membership.
SET lock_timeout = '5s';

DO $$
BEGIN
  -- Whether one user can sign in without any provider: the same tests the password login makes,
  -- including that no other org enforces SSO on their email unless they own that org too.
  EXECUTE format($f$
    CREATE FUNCTION relay_break_glass_ready(p_user text) RETURNS boolean
      LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, %I, pg_temp
    AS $body$
      SELECT EXISTS (
        SELECT 1 FROM users u
          JOIN user_credentials c ON c.user_id = u.id
         WHERE u.id = p_user
           AND u.disabled_at IS NULL
           AND u.email_verified_at IS NOT NULL
           AND (c.totp_secret IS NOT NULL OR c.totp_sealed IS NOT NULL)
           AND (relay_sso_enforced_org(u.email) IS NULL
                OR EXISTS (SELECT 1 FROM org_memberships o
                            WHERE o.user_id = u.id AND o.role = 'owner'
                              AND o.org_id = relay_sso_enforced_org(u.email))))
    $body$
  $f$, current_schema());

  -- The org's owners with what each has for signing in, for its owners and admins; no rows
  -- for anyone else. Booleans only: no credential leaves the database.
  EXECUTE format($f$
    CREATE FUNCTION relay_org_break_glass(p_user text, p_org_id text)
      RETURNS TABLE (user_id text, email text, display_name text, has_password boolean,
                     has_totp boolean, ready boolean)
      LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, %I, pg_temp
    AS $body$
      SELECT u.id, u.email, u.display_name, c.user_id IS NOT NULL,
             COALESCE(c.totp_secret IS NOT NULL OR c.totp_sealed IS NOT NULL, false),
             relay_break_glass_ready(u.id)
        FROM org_memberships o
        JOIN users u ON u.id = o.user_id
        LEFT JOIN user_credentials c ON c.user_id = u.id
       WHERE o.org_id = p_org_id AND o.role = 'owner'
         AND EXISTS (SELECT 1 FROM org_memberships me
                      WHERE me.org_id = p_org_id AND me.user_id = p_user
                        AND me.role IN ('owner', 'admin'))
       ORDER BY u.email
    $body$
  $f$, current_schema());

  -- Whether a password sign-in for this user may pass the enforcement of the org that enforces
  -- SSO on this email: only one of that org's break-glass owners.
  EXECUTE format($f$
    CREATE FUNCTION relay_sso_break_glass(p_user text, p_email text) RETURNS boolean
      LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, %I, pg_temp
    AS $body$
      SELECT EXISTS (
        SELECT 1 FROM org_memberships o
         WHERE o.user_id = p_user AND o.role = 'owner'
           AND o.org_id = relay_sso_enforced_org(p_email))
        AND relay_break_glass_ready(p_user)
    $body$
  $f$, current_schema());

  -- As 0163's (no later migration changed it), and turning enforcement on also needs a
  -- break-glass owner. Other owners' rows are read without locks: a concurrent change can still
  -- leave none, as any later change can (D-2402).
  EXECUTE format($f$
    CREATE OR REPLACE FUNCTION relay_enforce_org_sso(p_user text, p_org_id text,
                                                     p_enforced boolean)
      RETURNS text
      LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, %I, pg_temp
    AS $body$
    BEGIN
      IF relay_org_role_locked(p_user, p_org_id) IS DISTINCT FROM 'owner' THEN
        RETURN 'denied';
      END IF;
      PERFORM 1 FROM org_sso WHERE org_id = p_org_id FOR NO KEY UPDATE;
      IF NOT FOUND THEN
        RETURN 'not_configured';
      END IF;
      IF p_enforced AND NOT EXISTS (
        SELECT 1 FROM org_domains WHERE org_id = p_org_id AND verified_at IS NOT NULL
      ) THEN
        RETURN 'no_verified_domain';
      END IF;
      IF p_enforced AND NOT EXISTS (
        SELECT 1 FROM org_memberships o
         WHERE o.org_id = p_org_id AND o.role = 'owner' AND relay_break_glass_ready(o.user_id)
      ) THEN
        RETURN 'no_break_glass';
      END IF;
      UPDATE org_sso SET enforced = p_enforced, updated_at = now(), updated_by = p_user
       WHERE org_id = p_org_id;
      RETURN 'done';
    END
    $body$
  $f$, current_schema());
END
$$;
REVOKE ALL ON FUNCTION relay_break_glass_ready(text) FROM PUBLIC;
REVOKE ALL ON FUNCTION relay_org_break_glass(text, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION relay_sso_break_glass(text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION relay_org_break_glass(text, text) TO relay_api;
GRANT EXECUTE ON FUNCTION relay_sso_break_glass(text, text) TO relay_api;
