-- Up Migration
-- TOTP set up from the account page (REQ-725, D-2130). A secret waits in totp_enrolments until
-- the person proves their app shows the same codes, so a half-finished set-up never locks anyone
-- out. Multi mode makes TOTP optional until an org needs it (D-V3-6), so a user_credentials row
-- may now hold no TOTP secret at all; it still never holds both forms. The api still can't write
-- the secret columns (REQ-276): turning TOTP on or off goes through the two owner's functions
-- below, each fenced the way the account page needs. user_credentials holds one row per local
-- user, so the constraint swap scans a small table once.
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
CREATE INDEX totp_enrolments_expires_idx ON totp_enrolments (expires_at);

GRANT SELECT, INSERT, UPDATE, DELETE ON totp_enrolments TO relay_api;

DO $$
BEGIN
  -- Turns TOTP on only while it is off, so two confirms at once can't swap secrets, and records
  -- the confirming code's step so that code can't sign in too. Exactly one form is passed.
  EXECUTE format($f$
    CREATE FUNCTION relay_totp_enable(
      p_user_id text, p_secret bytea, p_sealed bytea, p_kek_id text, p_step bigint
    ) RETURNS boolean
      LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, %I, pg_temp
    AS $body$
      WITH done AS (
        UPDATE user_credentials
           SET totp_secret = p_secret, totp_sealed = p_sealed, totp_kek_id = p_kek_id,
               totp_last_step = p_step, updated_at = now()
         WHERE user_id = p_user_id AND totp_secret IS NULL AND totp_sealed IS NULL
           AND (p_secret IS NULL) <> (p_sealed IS NULL)
        RETURNING 1
      )
      SELECT EXISTS (SELECT 1 FROM done)
    $body$
  $f$, current_schema());
  -- Turns TOTP off only while the stored secret is still the one the caller checked the code
  -- against, and only if that code's step is newer than the last one used (no replay).
  EXECUTE format($f$
    CREATE FUNCTION relay_totp_disable(
      p_user_id text, p_secret bytea, p_sealed bytea, p_kek_id text, p_step bigint
    ) RETURNS boolean
      LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, %I, pg_temp
    AS $body$
      WITH done AS (
        UPDATE user_credentials
           SET totp_secret = NULL, totp_sealed = NULL, totp_kek_id = NULL,
               totp_last_step = p_step, updated_at = now()
         WHERE user_id = p_user_id
           AND totp_last_step < p_step
           AND totp_secret IS NOT DISTINCT FROM p_secret
           AND totp_sealed IS NOT DISTINCT FROM p_sealed
           AND totp_kek_id IS NOT DISTINCT FROM p_kek_id
           AND (totp_secret IS NOT NULL OR totp_sealed IS NOT NULL)
        RETURNING 1
      )
      SELECT EXISTS (SELECT 1 FROM done)
    $body$
  $f$, current_schema());
  -- Whether anyone else shares an org with the user (D-V3-6): another org member, or another
  -- member of any workspace in one of the user's orgs, since an accepted workspace invite adds
  -- only a workspace membership. The api sees only the served workspace's org through RLS, so
  -- this answers the one yes or no across all of them and returns nothing else.
  EXECUTE format($f$
    CREATE FUNCTION relay_user_in_shared_org(p_user_id text) RETURNS boolean
      LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, %I, pg_temp
    AS $body$
      WITH mine AS (
        SELECT org_id FROM org_memberships WHERE user_id = p_user_id
        UNION
        SELECT w.org_id FROM workspace_memberships wm
          JOIN workspaces w ON w.id = wm.workspace_id
         WHERE wm.user_id = p_user_id
      )
      SELECT EXISTS (
        SELECT 1 FROM org_memberships m
         WHERE m.org_id IN (SELECT org_id FROM mine) AND m.user_id <> p_user_id
      ) OR EXISTS (
        SELECT 1 FROM workspace_memberships wm
          JOIN workspaces w ON w.id = wm.workspace_id
         WHERE w.org_id IN (SELECT org_id FROM mine) AND wm.user_id <> p_user_id
      )
    $body$
  $f$, current_schema());
END
$$;
REVOKE ALL ON FUNCTION relay_totp_enable(text, bytea, bytea, text, bigint) FROM PUBLIC;
REVOKE ALL ON FUNCTION relay_totp_disable(text, bytea, bytea, text, bigint) FROM PUBLIC;
REVOKE ALL ON FUNCTION relay_user_in_shared_org(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION relay_totp_enable(text, bytea, bytea, text, bigint) TO relay_api;
GRANT EXECUTE ON FUNCTION relay_totp_disable(text, bytea, bytea, text, bigint) TO relay_api;
GRANT EXECUTE ON FUNCTION relay_user_in_shared_org(text) TO relay_api;
