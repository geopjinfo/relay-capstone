-- Up Migration
-- REQ-736 part two (D-2214). Sign-in through an org's own OIDC provider, found by the email's
-- domain. Sign-in runs before any session or workspace is known, so these owner's functions read
-- an org's provider and add a person to the org on the api's behalf. Each re-checks under its
-- locks that the email's domain is still verified for that org and that the provider is still
-- set, so a sign-in racing the owner removing either adds no one.
--
-- Lock order, as every org write since D-2212: the workspace member lock, the person's users row,
-- their org_memberships row, then the org's rows: org_sso before org_domains, as the owner's
-- domain removal takes them, and the workspace last.
--
-- These trust the api: relay_sso_join adds whoever the api names through any domain the org
-- verified, and relay_sso_provider returns a sealed secret before any sign-in. The api calls them
-- only after the org's provider vouched for a verified email in that domain.
SET lock_timeout = '5s';

DO $$
BEGIN
  -- The provider a sign-in uses, secret sealed; no row when the org has none.
  EXECUTE format($f$
    CREATE FUNCTION relay_sso_provider(p_org_id text)
      RETURNS TABLE (issuer text, client_id text, client_secret_sealed bytea,
                     client_secret_kek text)
      LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, %I, pg_temp
    AS $body$
      SELECT s.issuer, s.client_id, s.client_secret_sealed, s.client_secret_kek
        FROM org_sso s
       WHERE s.org_id = p_org_id
    $body$
  $f$, current_schema());

  -- The org that verified this domain and has a provider, if any.
  EXECUTE format($f$
    CREATE FUNCTION relay_sso_org_for_domain(p_domain text) RETURNS text
      LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, %I, pg_temp
    AS $body$
      SELECT d.org_id
        FROM org_domains d
        JOIN org_sso s ON s.org_id = d.org_id
       WHERE d.domain = lower(p_domain) AND d.verified_at IS NOT NULL
    $body$
  $f$, current_schema());

  -- The workspace SSO adds people to: the org's oldest one that isn't archived.
  EXECUTE format($f$
    CREATE FUNCTION relay_sso_workspace(p_org_id text) RETURNS text
      LANGUAGE sql STABLE SET search_path = pg_catalog, %I, pg_temp
    AS $body$
      SELECT w.id FROM workspaces w
       WHERE w.org_id = p_org_id AND w.archived_at IS NULL
       ORDER BY w.created_at, w.id
       LIMIT 1
    $body$
  $f$, current_schema());

  -- The chosen workspace, locked against an archive and checked again under the lock.
  EXECUTE format($f$
    CREATE FUNCTION relay_sso_workspace_locked(p_workspace text) RETURNS boolean
      LANGUAGE sql VOLATILE SET search_path = pg_catalog, %I, pg_temp
    AS $body$
      SELECT EXISTS (
        SELECT 1 FROM workspaces WHERE id = p_workspace AND archived_at IS NULL FOR SHARE)
    $body$
  $f$, current_schema());

  -- Still verified for the org, with a provider, read under a share lock so the owner can't
  -- remove either until this transaction ends: org_sso first, as relay_remove_org_domain locks
  -- it before deleting the domain. Returns the join role, or NULL.
  EXECUTE format($f$
    CREATE FUNCTION relay_sso_join_role_locked(p_org_id text, p_domain text) RETURNS text
      LANGUAGE plpgsql VOLATILE SET search_path = pg_catalog, %I, pg_temp
    AS $body$
    DECLARE
      v_role text;
    BEGIN
      SELECT join_role INTO v_role FROM org_sso WHERE org_id = p_org_id FOR SHARE;
      IF v_role IS NULL THEN
        RETURN NULL;
      END IF;
      PERFORM 1 FROM org_domains
       WHERE org_id = p_org_id AND domain = lower(p_domain) AND verified_at IS NOT NULL
         FOR SHARE;
      RETURN CASE WHEN FOUND THEN v_role END;
    END
    $body$
  $f$, current_schema());

  -- Adds an existing person to the org on an SSO sign-in: a plain org member with the join role
  -- in the SSO workspace, which becomes their last one. 'joined', 'member' or 'manager' (already
  -- in the org, nothing changes; 'manager' is an owner or admin of the org or of any of its
  -- workspaces, whom the TOTP rule for admins covers), 'not_configured' (the domain or provider
  -- went) or 'no_workspace'.
  EXECUTE format($f$
    CREATE FUNCTION relay_sso_join(p_user text, p_org_id text, p_domain text) RETURNS text
      LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, %I, pg_temp
    AS $body$
    DECLARE
      v_ws text := relay_sso_workspace(p_org_id);
      v_org_role text;
      v_role text;
    BEGIN
      IF v_ws IS NULL THEN
        RETURN 'no_workspace';
      END IF;
      PERFORM pg_advisory_xact_lock(hashtextextended('relay.members:' || v_ws, 0));
      PERFORM 1 FROM users WHERE id = p_user FOR NO KEY UPDATE;
      SELECT role INTO v_org_role FROM org_memberships
       WHERE user_id = p_user AND org_id = p_org_id FOR SHARE;
      v_role := relay_sso_join_role_locked(p_org_id, p_domain);
      IF v_role IS NULL THEN
        RETURN 'not_configured';
      END IF;
      IF v_org_role IN ('owner', 'admin') OR EXISTS (
        SELECT 1 FROM workspace_memberships m
          JOIN workspaces w ON w.id = m.workspace_id AND w.org_id = p_org_id
         WHERE m.user_id = p_user AND m.role IN ('owner', 'admin')
      ) THEN
        RETURN 'manager';
      END IF;
      IF v_org_role IS NOT NULL THEN
        RETURN 'member';
      END IF;
      IF NOT relay_sso_workspace_locked(v_ws) THEN
        RETURN 'no_workspace';
      END IF;
      INSERT INTO org_memberships (user_id, org_id, role) VALUES (p_user, p_org_id, 'member');
      INSERT INTO workspace_memberships (workspace_id, user_id, role)
      VALUES (v_ws, p_user, v_role)
      ON CONFLICT DO NOTHING;
      UPDATE users SET last_workspace_id = v_ws WHERE id = p_user;
      RETURN 'joined';
    END
    $body$
  $f$, current_schema());

  -- Creates an SSO-only person in the org, as relay_sso_join adds one. 'created',
  -- 'email_taken', 'not_configured' or 'no_workspace'. The email must be in the domain.
  EXECUTE format($f$
    CREATE FUNCTION relay_sso_create_user(
      p_user text, p_email text, p_name text, p_org_id text, p_domain text
    ) RETURNS text
      LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, %I, pg_temp
    AS $body$
    DECLARE
      v_ws text := relay_sso_workspace(p_org_id);
      v_role text;
    BEGIN
      IF split_part(lower(p_email), '@', 2) IS DISTINCT FROM lower(p_domain) THEN
        RETURN 'not_configured';
      END IF;
      IF v_ws IS NULL THEN
        RETURN 'no_workspace';
      END IF;
      PERFORM pg_advisory_xact_lock(hashtextextended('relay.members:' || v_ws, 0));
      v_role := relay_sso_join_role_locked(p_org_id, p_domain);
      IF v_role IS NULL THEN
        RETURN 'not_configured';
      END IF;
      IF NOT relay_sso_workspace_locked(v_ws) THEN
        RETURN 'no_workspace';
      END IF;
      INSERT INTO users (id, email, display_name, last_workspace_id)
      VALUES (p_user, p_email, p_name, v_ws)
      ON CONFLICT ((lower(email))) DO NOTHING;
      IF NOT FOUND THEN
        RETURN 'email_taken';
      END IF;
      INSERT INTO org_memberships (user_id, org_id, role) VALUES (p_user, p_org_id, 'member');
      INSERT INTO workspace_memberships (workspace_id, user_id, role) VALUES (v_ws, p_user, v_role);
      RETURN 'created';
    END
    $body$
  $f$, current_schema());
END
$$;
REVOKE ALL ON FUNCTION relay_sso_workspace(text) FROM PUBLIC;
REVOKE ALL ON FUNCTION relay_sso_join_role_locked(text, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION relay_sso_workspace_locked(text) FROM PUBLIC;
REVOKE ALL ON FUNCTION relay_sso_provider(text) FROM PUBLIC;
REVOKE ALL ON FUNCTION relay_sso_org_for_domain(text) FROM PUBLIC;
REVOKE ALL ON FUNCTION relay_sso_join(text, text, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION relay_sso_create_user(text, text, text, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION relay_sso_provider(text) TO relay_api;
GRANT EXECUTE ON FUNCTION relay_sso_org_for_domain(text) TO relay_api;
GRANT EXECUTE ON FUNCTION relay_sso_join(text, text, text) TO relay_api;
GRANT EXECUTE ON FUNCTION relay_sso_create_user(text, text, text, text, text) TO relay_api;

