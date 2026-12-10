-- Up Migration
-- Sign-up with Google or GitHub (REQ-720, REQ-722, D-2202). Like relay_sign_up (0151), but the
-- account has no password: its email is verified at once, since the provider vouched for it,
-- and the provider link is made in the same subtransaction, so the account never exists
-- without a way to sign in. A taken email, org slug or provider account writes nothing.
SET lock_timeout = '5s';

DO $$
BEGIN
  EXECUTE format($f$
    CREATE FUNCTION relay_sign_up_with_provider(
      p_user_id text, p_email text, p_display_name text, p_issuer text, p_subject text,
      p_org_id text, p_org_name text, p_org_slug text, p_workspace_id text
    ) RETURNS text
      LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, %I, pg_temp
    AS $body$
    DECLARE
      v_constraint text;
    BEGIN
      BEGIN
        INSERT INTO users (id, email, display_name, email_verified_at)
          VALUES (p_user_id, lower(p_email), p_display_name, now());
        INSERT INTO user_identities (issuer, subject, user_id, email)
          VALUES (p_issuer, p_subject, p_user_id, lower(p_email));
        IF p_org_id IS NOT NULL THEN
          IF relay_create_org(p_user_id, p_org_id, p_org_name, p_org_slug, p_workspace_id) <> 'done' THEN
            RAISE EXCEPTION 'relay_create_org refused a new account' USING ERRCODE = 'P0001';
          END IF;
          UPDATE organizations SET personal = true WHERE id = p_org_id;
        END IF;
      EXCEPTION WHEN unique_violation THEN
        GET STACKED DIAGNOSTICS v_constraint = CONSTRAINT_NAME;
        IF v_constraint = 'organizations_slug_key' THEN
          RETURN 'slug_taken';
        END IF;
        IF v_constraint = 'users_email_key' THEN
          RETURN 'email_taken';
        END IF;
        IF v_constraint = 'user_identities_pkey' THEN
          RETURN 'identity_taken';
        END IF;
        RAISE;
      END;
      RETURN 'created';
    END
    $body$
  $f$, current_schema());
END
$$;
REVOKE ALL ON FUNCTION relay_sign_up_with_provider(text, text, text, text, text, text, text, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION relay_sign_up_with_provider(text, text, text, text, text, text, text, text, text) TO relay_api;

