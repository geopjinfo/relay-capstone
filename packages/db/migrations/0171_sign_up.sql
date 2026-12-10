-- Up Migration
-- Public sign-up in multi mode (REQ-720, D-2200). The api role can't insert users or
-- credentials; this owner's function creates an unverified account with its argon2id password,
-- and, unless the person signs up from an invite (D-V3-7), a personal org through
-- relay_create_org (0150), marked personal. All of it commits together or not at all: an email
-- already in use answers 'email_taken', an org slug in use 'slug_taken' (the caller picks
-- another), and in both cases nothing is written.
SET lock_timeout = '5s';

DO $$
BEGIN
  EXECUTE format($f$
    CREATE FUNCTION relay_sign_up(
      p_user_id text, p_email text, p_display_name text, p_password_hash text,
      p_org_id text, p_org_name text, p_org_slug text, p_workspace_id text
    ) RETURNS text
      LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, %I, pg_temp
    AS $body$
    DECLARE
      v_constraint text;
    BEGIN
      IF p_password_hash NOT LIKE '$argon2id$%%' THEN
        RAISE EXCEPTION 'relay_sign_up takes an argon2id hash' USING ERRCODE = '22023';
      END IF;
      BEGIN
        INSERT INTO users (id, email, display_name) VALUES (p_user_id, lower(p_email), p_display_name);
        INSERT INTO user_credentials (user_id, password_hash, totp_secret)
          VALUES (p_user_id, p_password_hash, NULL);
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
        RAISE;
      END;
      RETURN 'created';
    END
    $body$
  $f$, current_schema());
END
$$;
REVOKE ALL ON FUNCTION relay_sign_up(text, text, text, text, text, text, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION relay_sign_up(text, text, text, text, text, text, text, text) TO relay_api;
