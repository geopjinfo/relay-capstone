-- Up Migration
-- REQ-729 part one (D-2400). Who may join: the install's policy in single mode (the default
-- org's row) and one org's in multi mode. Like org SSO (0163), the api role holds no grant on
-- the table: owner's functions check the caller's org role and read or write only that org's
-- row. In single mode the route's own permission check (settings:manage) stands in for the org
-- role, so the install functions take no user role and touch only the default org's row.
--
-- Lock order, as every org write since D-2212: the caller's users row, their org_memberships row,
-- then the row written.
SET lock_timeout = '5s';

CREATE TABLE access_policies (
  org_id        text PRIMARY KEY REFERENCES organizations (id) ON DELETE CASCADE,
  mode          text NOT NULL CHECK (mode IN ('anyone', 'allowed_domains', 'invite_only')),
  -- Checked domain by domain by the api's contract; here only the shape and the cap.
  domains       jsonb NOT NULL DEFAULT '[]'::jsonb
                CHECK (jsonb_typeof(domains) = 'array' AND jsonb_array_length(domains) <= 50),
  default_role  text NOT NULL DEFAULT 'viewer'
                CHECK (default_role IN ('editor', 'approver', 'viewer')),
  updated_at    timestamptz NOT NULL DEFAULT now(),
  updated_by    text REFERENCES users (id) ON DELETE SET NULL,
  CHECK (mode <> 'allowed_domains' OR jsonb_array_length(domains) > 0)
);
CREATE INDEX access_policies_updated_by_idx ON access_policies (updated_by)
  WHERE updated_by IS NOT NULL;

ALTER TABLE access_policies ENABLE ROW LEVEL SECURITY;
-- The api has no grant today and reads through the owner functions below; the org policy is what
-- REQ-703's RLS lint asks of an org_id table, so a later grant can't skip org scoping.
CREATE POLICY access_policies_api_org ON access_policies AS RESTRICTIVE TO relay_api
  USING (org_id IN (SELECT workspaces.org_id FROM workspaces
                    WHERE workspaces.id = current_setting('relay.workspace_id', true)))
  WITH CHECK (org_id IN (SELECT workspaces.org_id FROM workspaces
                         WHERE workspaces.id = current_setting('relay.workspace_id', true)));

DO $$
BEGIN
  -- An org's policy for its owners and admins: one row whose `allowed` says whether the caller
  -- may see it, with the policy columns null when the org has never set one. A multi-mode org
  -- can't be open to anyone, so an `anyone` left on the default org from single mode reads as
  -- invite only.
  EXECUTE format($f$
    CREATE FUNCTION relay_access_policy(p_user text, p_org_id text)
      RETURNS TABLE (allowed boolean, mode text, domains jsonb, default_role text,
                     updated_at timestamptz)
      LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, %I, pg_temp
    AS $body$
      SELECT m.role IN ('owner', 'admin'),
             CASE WHEN p.mode = 'anyone' THEN 'invite_only' ELSE p.mode END,
             p.domains, p.default_role, p.updated_at
        FROM (SELECT 1) one
        LEFT JOIN org_memberships m ON m.user_id = p_user AND m.org_id = p_org_id
        LEFT JOIN access_policies p ON p.org_id = p_org_id AND m.role IN ('owner', 'admin')
    $body$
  $f$, current_schema());

  -- Sets an org's policy for one of its owners or admins: 'done', 'denied' for anyone else, or
  -- 'invalid' for `anyone`, which no multi-mode org may choose.
  EXECUTE format($f$
    CREATE FUNCTION relay_set_access_policy(p_user text, p_org_id text, p_mode text,
                                            p_domains jsonb, p_default_role text)
      RETURNS text
      LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, %I, pg_temp
    AS $body$
    DECLARE
      v_role text := relay_org_role_locked(p_user, p_org_id);
    BEGIN
      IF v_role IS NULL OR v_role NOT IN ('owner', 'admin') THEN
        RETURN 'denied';
      END IF;
      IF p_mode = 'anyone' THEN
        RETURN 'invalid';
      END IF;
      INSERT INTO access_policies (org_id, mode, domains, default_role, updated_at, updated_by)
      VALUES (p_org_id, p_mode, p_domains, p_default_role, now(), p_user)
      ON CONFLICT (org_id) DO UPDATE
        SET mode = EXCLUDED.mode, domains = EXCLUDED.domains,
            default_role = EXCLUDED.default_role, updated_at = now(), updated_by = p_user;
      RETURN 'done';
    END
    $body$
  $f$, current_schema());

  -- The install's policy in single mode: the default org's row, if any.
  EXECUTE format($f$
    CREATE FUNCTION relay_install_access_policy()
      RETURNS TABLE (mode text, domains jsonb, default_role text, updated_at timestamptz)
      LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, %I, pg_temp
    AS $body$
      SELECT mode, domains, default_role, updated_at
        FROM access_policies WHERE org_id = 'org_default'
    $body$
  $f$, current_schema());

  -- Sets the install's policy; the api checked the caller's settings permission first.
  EXECUTE format($f$
    CREATE FUNCTION relay_set_install_access_policy(p_user text, p_mode text, p_domains jsonb,
                                                    p_default_role text)
      RETURNS void
      LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, %I, pg_temp
    AS $body$
    BEGIN
      -- Keeps updated_by's user until the insert, in the users-first order of D-2212.
      PERFORM 1 FROM users WHERE id = p_user FOR KEY SHARE;
      INSERT INTO access_policies (org_id, mode, domains, default_role, updated_at, updated_by)
      VALUES ('org_default', p_mode, p_domains, p_default_role, now(),
              (SELECT id FROM users WHERE id = p_user))
      ON CONFLICT (org_id) DO UPDATE
        SET mode = EXCLUDED.mode, domains = EXCLUDED.domains,
            default_role = EXCLUDED.default_role, updated_at = now(),
            updated_by = EXCLUDED.updated_by;
    END
    $body$
  $f$, current_schema());
END
$$;

REVOKE ALL ON FUNCTION relay_access_policy(text, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION relay_set_access_policy(text, text, text, jsonb, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION relay_install_access_policy() FROM PUBLIC;
REVOKE ALL ON FUNCTION relay_set_install_access_policy(text, text, jsonb, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION relay_access_policy(text, text) TO relay_api;
GRANT EXECUTE ON FUNCTION relay_set_access_policy(text, text, text, jsonb, text) TO relay_api;
GRANT EXECUTE ON FUNCTION relay_install_access_policy() TO relay_api;
GRANT EXECUTE ON FUNCTION relay_set_install_access_policy(text, text, jsonb, text) TO relay_api;
