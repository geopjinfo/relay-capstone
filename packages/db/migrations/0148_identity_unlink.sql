-- Up Migration
-- Unlinking a Google or GitHub sign-in from the account page (REQ-722, D-2134). The api role can
-- only read and add links (0008); removing one goes through this owner's function, which keeps
-- the account able to sign in: a link goes only while the user has a password or another link.
-- The user row is locked first, so two unlinks at once can't each see the other's link remain.
SET lock_timeout = '5s';

DO $$
BEGIN
  EXECUTE format($f$
    CREATE FUNCTION relay_unlink_identity(p_user_id text, p_issuer text)
      RETURNS text
      LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, %I, pg_temp
    AS $body$
    BEGIN
      PERFORM 1 FROM users WHERE id = p_user_id FOR UPDATE;
      IF NOT FOUND THEN
        RETURN 'not_linked';
      END IF;
      IF NOT EXISTS (
        SELECT 1 FROM user_identities WHERE user_id = p_user_id AND issuer = p_issuer
      ) THEN
        RETURN 'not_linked';
      END IF;
      IF NOT EXISTS (
        SELECT 1 FROM user_credentials WHERE user_id = p_user_id AND password_hash IS NOT NULL
      ) AND NOT EXISTS (
        SELECT 1 FROM user_identities WHERE user_id = p_user_id AND issuer <> p_issuer
      ) THEN
        RETURN 'last_method';
      END IF;
      DELETE FROM user_identities WHERE user_id = p_user_id AND issuer = p_issuer;
      RETURN 'unlinked';
    END
    $body$
  $f$, current_schema());
END
$$;
REVOKE ALL ON FUNCTION relay_unlink_identity(text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION relay_unlink_identity(text, text) TO relay_api;
