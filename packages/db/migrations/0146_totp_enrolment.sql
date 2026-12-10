-- Up Migration
-- TOTP set up from the account page (REQ-725, D-2130). A secret waits in totp_enrolments until
-- the person proves their app shows the same codes, so a half-finished set-up never locks anyone
-- out. Multi mode makes TOTP optional until an org needs it (D-V3-6), so a user_credentials row
-- may now hold no TOTP secret at all; it still never holds both forms. The api writes the TOTP
-- columns: confirming a set-up fills them, turning TOTP off clears them. Both tables hold one row
-- per local user at most, so the constraint swap scans a small table once.
SET lock_timeout = '5s';

ALTER TABLE user_credentials
  DROP CONSTRAINT user_credentials_totp_one_form,
  ADD CONSTRAINT user_credentials_totp_at_most_one_form
    CHECK (totp_secret IS NULL OR totp_sealed IS NULL);

CREATE TABLE totp_enrolments (
  user_id      text PRIMARY KEY REFERENCES users (id) ON DELETE CASCADE,
  -- The same two forms as user_credentials (REQ-276): raw without a KEK, sealed with one.
  totp_secret  bytea CHECK (octet_length(totp_secret) = 20),
  totp_sealed  bytea CHECK (octet_length(totp_sealed) = 49),
  totp_kek_id  text CHECK (totp_kek_id ~ '^[0-9a-f]{16}$'),
  created_at   timestamptz NOT NULL DEFAULT now(),
  expires_at   timestamptz NOT NULL,
  CHECK ((totp_secret IS NULL) <> (totp_sealed IS NULL)),
  CHECK ((totp_sealed IS NULL) = (totp_kek_id IS NULL)),
  CHECK (expires_at > created_at)
);

GRANT SELECT, INSERT, UPDATE, DELETE ON totp_enrolments TO relay_api;
GRANT UPDATE (totp_secret, totp_sealed, totp_kek_id) ON user_credentials TO relay_api;


-- Whether one of the user's orgs has someone else in it (D-V3-6): then TOTP can't be turned off.
-- The api sees only the served workspace's org through RLS, so this owner's function answers the
-- one yes or no across all of them and returns nothing else.
DO $$
BEGIN
  EXECUTE format($f$
    CREATE FUNCTION relay_user_in_shared_org(p_user_id text) RETURNS boolean
      LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, %I, pg_temp
    AS $body$
      SELECT EXISTS (
        SELECT 1 FROM org_memberships mine
        JOIN org_memberships other ON other.org_id = mine.org_id AND other.user_id <> mine.user_id
        WHERE mine.user_id = p_user_id
      )
    $body$
  $f$, current_schema());
END
$$;
REVOKE ALL ON FUNCTION relay_user_in_shared_org(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION relay_user_in_shared_org(text) TO relay_api;
