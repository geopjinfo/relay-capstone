-- Up Migration
-- The account page (REQ-726, D-2132). A user's own profile, password and sign-in links, read and
-- changed by the person. users gains when its email was proved (sign-up sets it on verify, REQ-721);
-- every user before this was made by an operator who proved who they were (RUNBOOK proofing), so
-- they count as verified from their creation. users is small (one row per person), so the backfill
-- is one short UPDATE. user_identities gains the provider's email, shown next to each link.
SET lock_timeout = '5s';

ALTER TABLE users ADD COLUMN email_verified_at timestamptz;
UPDATE users SET email_verified_at = created_at;

ALTER TABLE user_identities ADD COLUMN email text CHECK (char_length(email) <= 254);

-- The person renames themselves; nothing else about the row.
GRANT UPDATE (display_name) ON users TO relay_api;

DO $$
BEGIN
  -- Sets a password, fenced on the hash the caller checked the current password against, or on
  -- there being none yet (an account that signs in through a provider adds its first). The api
  -- role can't write password_hash itself, as with the TOTP secret (REQ-276, D-2130).
  EXECUTE format($f$
    CREATE FUNCTION relay_set_password(p_user_id text, p_expected_hash text, p_new_hash text)
      RETURNS boolean
      LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, %I, pg_temp
    AS $body$
    DECLARE
      changed integer;
    BEGIN
      IF p_new_hash IS NULL OR p_new_hash NOT LIKE '$argon2id$%%' THEN
        RETURN false;
      END IF;
      IF p_expected_hash IS NULL THEN
        INSERT INTO user_credentials (user_id, password_hash)
        SELECT id, p_new_hash FROM users WHERE id = p_user_id AND disabled_at IS NULL
        ON CONFLICT (user_id) DO NOTHING;
      ELSE
        UPDATE user_credentials SET password_hash = p_new_hash, updated_at = now()
         WHERE user_id = p_user_id AND password_hash = p_expected_hash;
      END IF;
      GET DIAGNOSTICS changed = ROW_COUNT;
      RETURN changed = 1;
    END
    $body$
  $f$, current_schema());
  -- The orgs the user is the only owner of: account deletion waits until each is handed over
  -- (REQ-726). The api sees one org at a time through RLS, so this answers across all of them.
  EXECUTE format($f$
    CREATE FUNCTION relay_user_sole_owner_orgs(p_user_id text)
      RETURNS TABLE (org_id text, name text)
      LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, %I, pg_temp
    AS $body$
      SELECT o.id, o.name FROM org_memberships m
        JOIN organizations o ON o.id = m.org_id
       WHERE m.user_id = p_user_id AND m.role = 'owner'
         AND NOT EXISTS (
           SELECT 1 FROM org_memberships other
            WHERE other.org_id = m.org_id AND other.role = 'owner' AND other.user_id <> p_user_id
         )
       ORDER BY o.name, o.id
    $body$
  $f$, current_schema());
END
$$;
REVOKE ALL ON FUNCTION relay_set_password(text, text, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION relay_user_sole_owner_orgs(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION relay_set_password(text, text, text) TO relay_api;
GRANT EXECUTE ON FUNCTION relay_user_sole_owner_orgs(text) TO relay_api;
