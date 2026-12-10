-- Up Migration
-- REQ-737 part two (D-2219). An org's own provider can be a SAML IdP as well as an OIDC one. A
-- SAML IdP has no client id or secret: Relay keeps its sign-in URL, its entity ID (often not an
-- https URL, so not the OIDC issuer column) and its public signing certificates, which are not
-- secrets. A row holds exactly one protocol's fields. Locks as 0163: the caller's users row,
-- their org_memberships row, then the org_sso row.
SET lock_timeout = '5s';

ALTER TABLE org_sso
  ADD COLUMN protocol text NOT NULL DEFAULT 'oidc' CHECK (protocol IN ('oidc', 'saml')),
  ADD COLUMN saml_entry_point text
    CHECK (saml_entry_point ~ '^https://[^\s]+$' AND char_length(saml_entry_point) <= 2000),
  ADD COLUMN saml_idp_issuer text
    CHECK (char_length(saml_idp_issuer) BETWEEN 1 AND 500 AND saml_idp_issuer !~ '\s'),
  -- One to four PEM certificates or public keys; the api parses each before it gets here.
  ADD COLUMN saml_idp_certs text
    CHECK (char_length(saml_idp_certs) <= 20000 AND saml_idp_certs LIKE '-----BEGIN %'),
  ALTER COLUMN issuer DROP NOT NULL,
  ALTER COLUMN client_id DROP NOT NULL,
  ALTER COLUMN client_secret_sealed DROP NOT NULL,
  ALTER COLUMN client_secret_kek DROP NOT NULL,
  ADD CONSTRAINT org_sso_protocol_fields CHECK (
    CASE protocol
      WHEN 'oidc' THEN issuer IS NOT NULL AND client_id IS NOT NULL
        AND client_secret_sealed IS NOT NULL AND client_secret_kek IS NOT NULL
        AND saml_entry_point IS NULL AND saml_idp_issuer IS NULL AND saml_idp_certs IS NULL
      ELSE saml_entry_point IS NOT NULL AND saml_idp_issuer IS NOT NULL
        AND saml_idp_certs IS NOT NULL AND issuer IS NULL AND client_id IS NULL
        AND client_secret_sealed IS NULL AND client_secret_kek IS NULL
    END);

DROP FUNCTION relay_org_sso(text, text);
DROP FUNCTION relay_put_org_sso(text, text, text, text, bytea, text, text, text);
DROP FUNCTION relay_sso_provider(text);

DO $$
BEGIN
  -- As 0175's, with the protocol and the SAML fields.
  EXECUTE format($f$
    CREATE FUNCTION relay_org_sso(p_user text, p_org_id text)
      RETURNS TABLE (protocol text, issuer text, client_id text, saml_entry_point text,
                     saml_idp_issuer text, saml_idp_certs text, join_role text, mfa text,
                     enforced boolean, updated_at timestamptz)
      LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, %I, pg_temp
    AS $body$
      SELECT s.protocol, s.issuer, s.client_id, s.saml_entry_point, s.saml_idp_issuer,
             s.saml_idp_certs, s.join_role, s.mfa, s.enforced, s.updated_at
        FROM org_sso s
        JOIN org_memberships om ON om.org_id = s.org_id AND om.user_id = p_user
         AND om.role IN ('owner', 'admin')
       WHERE s.org_id = p_org_id
    $body$
  $f$, current_schema());

  -- As 0175's. Keeping the stored secret needs a stored OIDC provider: a SAML one has none, so
  -- moving from SAML to OIDC needs the secret. Enforcement carries over. 'done', 'denied' or
  -- 'secret_required'.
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
         WHERE org_id = p_org_id AND protocol = 'oidc';
        RETURN CASE WHEN FOUND THEN 'done' ELSE 'secret_required' END;
      END IF;
      INSERT INTO org_sso (org_id, protocol, issuer, client_id, client_secret_sealed,
                           client_secret_kek, join_role, mfa, updated_by)
      VALUES (p_org_id, 'oidc', p_issuer, p_client_id, p_secret, p_kek, p_join_role, p_mfa, p_user)
      ON CONFLICT (org_id) DO UPDATE
        SET protocol = 'oidc', issuer = EXCLUDED.issuer, client_id = EXCLUDED.client_id,
            client_secret_sealed = EXCLUDED.client_secret_sealed,
            client_secret_kek = EXCLUDED.client_secret_kek, saml_entry_point = NULL,
            saml_idp_issuer = NULL, saml_idp_certs = NULL, join_role = EXCLUDED.join_role,
            mfa = EXCLUDED.mfa, updated_at = now(), updated_by = p_user;
      RETURN 'done';
    END
    $body$
  $f$, current_schema());

  -- Sets the org's provider to a SAML IdP, replacing an OIDC one and dropping its secret.
  -- Enforcement carries over. 'done' or 'denied'.
  EXECUTE format($f$
    CREATE FUNCTION relay_put_org_saml(
      p_user text, p_org_id text, p_entry_point text, p_idp_issuer text, p_certs text,
      p_join_role text, p_mfa text
    ) RETURNS text
      LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, %I, pg_temp
    AS $body$
    BEGIN
      IF relay_org_role_locked(p_user, p_org_id) IS DISTINCT FROM 'owner' THEN
        RETURN 'denied';
      END IF;
      INSERT INTO org_sso (org_id, protocol, saml_entry_point, saml_idp_issuer, saml_idp_certs,
                           join_role, mfa, updated_by)
      VALUES (p_org_id, 'saml', p_entry_point, p_idp_issuer, p_certs, p_join_role, p_mfa, p_user)
      ON CONFLICT (org_id) DO UPDATE
        SET protocol = 'saml', issuer = NULL, client_id = NULL, client_secret_sealed = NULL,
            client_secret_kek = NULL, saml_entry_point = EXCLUDED.saml_entry_point,
            saml_idp_issuer = EXCLUDED.saml_idp_issuer, saml_idp_certs = EXCLUDED.saml_idp_certs,
            join_role = EXCLUDED.join_role, mfa = EXCLUDED.mfa, updated_at = now(),
            updated_by = p_user;
      RETURN 'done';
    END
    $body$
  $f$, current_schema());

  -- As 0175's, with the protocol and the SAML fields.
  EXECUTE format($f$
    CREATE FUNCTION relay_sso_provider(p_org_id text)
      RETURNS TABLE (protocol text, issuer text, client_id text, client_secret_sealed bytea,
                     client_secret_kek text, saml_entry_point text, saml_idp_issuer text,
                     saml_idp_certs text, mfa text, enforced boolean)
      LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, %I, pg_temp
    AS $body$
      SELECT s.protocol, s.issuer, s.client_id, s.client_secret_sealed, s.client_secret_kek,
             s.saml_entry_point, s.saml_idp_issuer, s.saml_idp_certs, s.mfa, s.enforced
        FROM org_sso s
       WHERE s.org_id = p_org_id
    $body$
  $f$, current_schema());
END
$$;
REVOKE ALL ON FUNCTION relay_org_sso(text, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION relay_put_org_sso(text, text, text, text, bytea, text, text, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION relay_put_org_saml(text, text, text, text, text, text, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION relay_sso_provider(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION relay_org_sso(text, text) TO relay_api;
GRANT EXECUTE ON FUNCTION relay_put_org_sso(text, text, text, text, bytea, text, text, text) TO relay_api;
GRANT EXECUTE ON FUNCTION relay_put_org_saml(text, text, text, text, text, text, text) TO relay_api;
GRANT EXECUTE ON FUNCTION relay_sso_provider(text) TO relay_api;
