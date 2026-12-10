-- Up Migration
-- REQ-736 part one (D-2213). An org in multi mode can bring its own OIDC provider and prove the
-- email domains it owns with a DNS TXT record. A verified domain belongs to one org install-wide.
-- The client secret is sealed by the api under the install's KEK before it gets here. The api
-- role holds no grant on either table: owner's functions check the caller's org role and read or
-- write only that org's rows. Only the org owner changes SSO; owners and admins can read it.
--
-- Lock order, as every org write since D-2212: the caller's users row, their org_memberships row,
-- then the rows written.
SET lock_timeout = '5s';

LOCK TABLE organizations IN SHARE ROW EXCLUSIVE MODE;

CREATE TABLE org_sso (
  org_id                text PRIMARY KEY REFERENCES organizations (id) ON DELETE CASCADE,
  issuer                text NOT NULL CHECK (issuer ~ '^https://[^\s]+$' AND char_length(issuer) <= 500),
  client_id             text NOT NULL CHECK (char_length(client_id) BETWEEN 1 AND 500),
  client_secret_sealed  bytea NOT NULL CHECK (octet_length(client_secret_sealed) BETWEEN 30 AND 2048),
  client_secret_kek     text NOT NULL CHECK (char_length(client_secret_kek) BETWEEN 1 AND 100),
  -- The role in the org's default workspace someone gets when SSO adds them (part two).
  join_role             text NOT NULL DEFAULT 'viewer' CHECK (join_role IN ('editor', 'approver', 'viewer')),
  enforced              boolean NOT NULL DEFAULT false,
  updated_at            timestamptz NOT NULL DEFAULT now(),
  updated_by            text REFERENCES users (id) ON DELETE SET NULL
);

CREATE TABLE org_domains (
  org_id       text NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  domain       text NOT NULL CHECK (
    char_length(domain) <= 253
    AND domain ~ '^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+([a-z]{2,63}|xn--[a-z0-9-]{1,59})$'),
  -- Published in DNS by the org, so not a secret; random so nobody can pre-publish it.
  challenge    text NOT NULL CHECK (challenge ~ '^[A-Za-z0-9_-]{32}$'),
  created_at   timestamptz NOT NULL DEFAULT now(),
  verified_at  timestamptz,
  PRIMARY KEY (org_id, domain)
);
-- One org owns a verified domain; others may hold an unverified claim on it.
CREATE UNIQUE INDEX org_domains_verified_key ON org_domains (domain) WHERE verified_at IS NOT NULL;

ALTER TABLE org_sso ENABLE ROW LEVEL SECURITY;
ALTER TABLE org_domains ENABLE ROW LEVEL SECURITY;
CREATE POLICY org_sso_api_org ON org_sso AS RESTRICTIVE TO relay_api
  USING (org_id IN (SELECT workspaces.org_id FROM workspaces
                    WHERE workspaces.id = current_setting('relay.workspace_id', true)))
  WITH CHECK (org_id IN (SELECT workspaces.org_id FROM workspaces
                         WHERE workspaces.id = current_setting('relay.workspace_id', true)));
CREATE POLICY org_domains_api_org ON org_domains AS RESTRICTIVE TO relay_api
  USING (org_id IN (SELECT workspaces.org_id FROM workspaces
                    WHERE workspaces.id = current_setting('relay.workspace_id', true)))
  WITH CHECK (org_id IN (SELECT workspaces.org_id FROM workspaces
                         WHERE workspaces.id = current_setting('relay.workspace_id', true)));

DO $$
BEGIN
  -- The caller's org role after locking their users row then their membership row, or NULL
  -- when they hold none. FOR SHARE keeps that role until the caller's write commits.
  EXECUTE format($f$
    CREATE FUNCTION relay_org_role_locked(p_user text, p_org_id text) RETURNS text
      LANGUAGE plpgsql VOLATILE SET search_path = pg_catalog, %I, pg_temp
    AS $body$
    DECLARE
      v_role text;
    BEGIN
      PERFORM 1 FROM users WHERE id = p_user FOR NO KEY UPDATE;
      SELECT role INTO v_role FROM org_memberships
       WHERE user_id = p_user AND org_id = p_org_id FOR SHARE;
      RETURN v_role;
    END
    $body$
  $f$, current_schema());

  -- The org's SSO settings without the secret, for its owners and admins; no row otherwise.
  EXECUTE format($f$
    CREATE FUNCTION relay_org_sso(p_user text, p_org_id text)
      RETURNS TABLE (issuer text, client_id text, join_role text, enforced boolean,
                     updated_at timestamptz)
      LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, %I, pg_temp
    AS $body$
      SELECT s.issuer, s.client_id, s.join_role, s.enforced, s.updated_at
        FROM org_sso s
        JOIN org_memberships om ON om.org_id = s.org_id AND om.user_id = p_user
         AND om.role IN ('owner', 'admin')
       WHERE s.org_id = p_org_id
    $body$
  $f$, current_schema());

  -- The org's domains, for its owners and admins.
  EXECUTE format($f$
    CREATE FUNCTION relay_org_domains(p_user text, p_org_id text)
      RETURNS TABLE (domain text, challenge text, created_at timestamptz,
                     verified_at timestamptz)
      LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, %I, pg_temp
    AS $body$
      SELECT d.domain, d.challenge, d.created_at, d.verified_at
        FROM org_domains d
        JOIN org_memberships om ON om.org_id = d.org_id AND om.user_id = p_user
         AND om.role IN ('owner', 'admin')
       WHERE d.org_id = p_org_id
       ORDER BY d.domain
    $body$
  $f$, current_schema());

  -- Sets the provider. A NULL secret keeps the stored one, which a first setup must send.
  -- 'done', 'denied' (not the owner) or 'secret_required'.
  EXECUTE format($f$
    CREATE FUNCTION relay_put_org_sso(
      p_user text, p_org_id text, p_issuer text, p_client_id text, p_secret bytea,
      p_kek text, p_join_role text
    ) RETURNS text
      LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, %I, pg_temp
    AS $body$
    BEGIN
      IF relay_org_role_locked(p_user, p_org_id) IS DISTINCT FROM 'owner' THEN
        RETURN 'denied';
      END IF;
      IF p_secret IS NULL THEN
        UPDATE org_sso
           SET issuer = p_issuer, client_id = p_client_id, join_role = p_join_role,
               updated_at = now(), updated_by = p_user
         WHERE org_id = p_org_id;
        RETURN CASE WHEN FOUND THEN 'done' ELSE 'secret_required' END;
      END IF;
      INSERT INTO org_sso (org_id, issuer, client_id, client_secret_sealed, client_secret_kek,
                           join_role, updated_by)
      VALUES (p_org_id, p_issuer, p_client_id, p_secret, p_kek, p_join_role, p_user)
      ON CONFLICT (org_id) DO UPDATE
        SET issuer = EXCLUDED.issuer, client_id = EXCLUDED.client_id,
            client_secret_sealed = EXCLUDED.client_secret_sealed,
            client_secret_kek = EXCLUDED.client_secret_kek, join_role = EXCLUDED.join_role,
            updated_at = now(), updated_by = p_user;
      RETURN 'done';
    END
    $body$
  $f$, current_schema());

  -- Turns enforcement on or off. 'done', 'denied', 'not_configured' (no provider) or
  -- 'no_verified_domain' (enforcing needs a domain to enforce on).
  EXECUTE format($f$
    CREATE FUNCTION relay_enforce_org_sso(p_user text, p_org_id text, p_enforced boolean)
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
      UPDATE org_sso SET enforced = p_enforced, updated_at = now(), updated_by = p_user
       WHERE org_id = p_org_id;
      RETURN 'done';
    END
    $body$
  $f$, current_schema());

  -- Removes the provider, which ends enforcement with it. 'done', 'denied' or 'not_configured'.
  EXECUTE format($f$
    CREATE FUNCTION relay_delete_org_sso(p_user text, p_org_id text) RETURNS text
      LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, %I, pg_temp
    AS $body$
    BEGIN
      IF relay_org_role_locked(p_user, p_org_id) IS DISTINCT FROM 'owner' THEN
        RETURN 'denied';
      END IF;
      DELETE FROM org_sso WHERE org_id = p_org_id;
      RETURN CASE WHEN FOUND THEN 'done' ELSE 'not_configured' END;
    END
    $body$
  $f$, current_schema());

  -- Claims a domain with a fresh challenge; claiming it again replaces an unverified challenge.
  -- 'done', 'denied', 'verified' (this org already proved it), 'taken' (another org proved it)
  -- or 'limit' (20 domains an org).
  EXECUTE format($f$
    CREATE FUNCTION relay_add_org_domain(
      p_user text, p_org_id text, p_domain text, p_challenge text
    ) RETURNS text
      LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, %I, pg_temp
    AS $body$
    BEGIN
      IF relay_org_role_locked(p_user, p_org_id) IS DISTINCT FROM 'owner' THEN
        RETURN 'denied';
      END IF;
      IF EXISTS (SELECT 1 FROM org_domains WHERE org_id = p_org_id AND domain = p_domain
                    AND verified_at IS NOT NULL) THEN
        RETURN 'verified';
      END IF;
      IF EXISTS (SELECT 1 FROM org_domains WHERE domain = p_domain AND org_id <> p_org_id
                    AND verified_at IS NOT NULL) THEN
        RETURN 'taken';
      END IF;
      IF (SELECT count(*) FROM org_domains WHERE org_id = p_org_id) >= 20
         AND NOT EXISTS (SELECT 1 FROM org_domains WHERE org_id = p_org_id AND domain = p_domain)
      THEN
        RETURN 'limit';
      END IF;
      INSERT INTO org_domains (org_id, domain, challenge) VALUES (p_org_id, p_domain, p_challenge)
      ON CONFLICT (org_id, domain) DO UPDATE
        SET challenge = EXCLUDED.challenge, created_at = now();
      RETURN 'done';
    END
    $body$
  $f$, current_schema());

  -- Marks a domain verified once the api has found its challenge in DNS. The api passes the
  -- challenge it checked, so a claim re-issued meanwhile isn't verified by an old record.
  -- 'done', 'denied', 'not_found' or 'taken' (another org verified it first).
  EXECUTE format($f$
    CREATE FUNCTION relay_verify_org_domain(
      p_user text, p_org_id text, p_domain text, p_challenge text
    ) RETURNS text
      LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, %I, pg_temp
    AS $body$
    BEGIN
      IF relay_org_role_locked(p_user, p_org_id) IS DISTINCT FROM 'owner' THEN
        RETURN 'denied';
      END IF;
      BEGIN
        UPDATE org_domains SET verified_at = COALESCE(verified_at, now())
         WHERE org_id = p_org_id AND domain = p_domain AND challenge = p_challenge;
      EXCEPTION WHEN unique_violation THEN
        RETURN 'taken';
      END;
      RETURN CASE WHEN FOUND THEN 'done' ELSE 'not_found' END;
    END
    $body$
  $f$, current_schema());

  -- Drops a domain. Enforcement ends with the org's last verified domain, since there is
  -- nothing left to enforce on. 'done', 'denied' or 'not_found'.
  EXECUTE format($f$
    CREATE FUNCTION relay_remove_org_domain(p_user text, p_org_id text, p_domain text)
      RETURNS text
      LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, %I, pg_temp
    AS $body$
    BEGIN
      IF relay_org_role_locked(p_user, p_org_id) IS DISTINCT FROM 'owner' THEN
        RETURN 'denied';
      END IF;
      PERFORM 1 FROM org_sso WHERE org_id = p_org_id FOR NO KEY UPDATE;
      DELETE FROM org_domains WHERE org_id = p_org_id AND domain = p_domain;
      IF NOT FOUND THEN
        RETURN 'not_found';
      END IF;
      UPDATE org_sso SET enforced = false, updated_at = now(), updated_by = p_user
       WHERE org_id = p_org_id AND enforced
         AND NOT EXISTS (SELECT 1 FROM org_domains
                          WHERE org_id = p_org_id AND verified_at IS NOT NULL);
      RETURN 'done';
    END
    $body$
  $f$, current_schema());
END
$$;
REVOKE ALL ON FUNCTION relay_org_role_locked(text, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION relay_org_sso(text, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION relay_org_domains(text, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION relay_put_org_sso(text, text, text, text, bytea, text, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION relay_enforce_org_sso(text, text, boolean) FROM PUBLIC;
REVOKE ALL ON FUNCTION relay_delete_org_sso(text, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION relay_add_org_domain(text, text, text, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION relay_verify_org_domain(text, text, text, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION relay_remove_org_domain(text, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION relay_org_sso(text, text) TO relay_api;
GRANT EXECUTE ON FUNCTION relay_org_domains(text, text) TO relay_api;
GRANT EXECUTE ON FUNCTION relay_put_org_sso(text, text, text, text, bytea, text, text) TO relay_api;
GRANT EXECUTE ON FUNCTION relay_enforce_org_sso(text, text, boolean) TO relay_api;
GRANT EXECUTE ON FUNCTION relay_delete_org_sso(text, text) TO relay_api;
GRANT EXECUTE ON FUNCTION relay_add_org_domain(text, text, text, text) TO relay_api;
GRANT EXECUTE ON FUNCTION relay_verify_org_domain(text, text, text, text) TO relay_api;
GRANT EXECUTE ON FUNCTION relay_remove_org_domain(text, text, text) TO relay_api;
