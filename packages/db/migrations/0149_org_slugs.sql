-- Up Migration
-- REQ-730, REQ-731 (D-2140). Orgs and workspaces get the slugs the console routes by, the personal
-- org mark, workspace archiving and each user's last used workspace. The api role sees only the
-- org of the workspace its transaction names, so the switcher and the org pages read through
-- owner's functions keyed on the signed-in user, which return that user's own rows and nothing
-- else, as 0135's lookups do.
SET lock_timeout = '5s';

-- All three up front, in the order requests take them (a session reads users, then the row
-- policies read workspaces before organizations), so a deploy under traffic waits instead of
-- deadlocking. It runs in one transaction, so a timed-out attempt changes nothing and can rerun.
LOCK TABLE users, workspaces, organizations IN ACCESS EXCLUSIVE MODE;

-- A generated default keeps every existing insert working; the create routes pass a chosen slug.
ALTER TABLE organizations
  ADD COLUMN slug text NOT NULL
    DEFAULT ('o-' || left(replace(gen_random_uuid()::text, '-', ''), 12))
    CONSTRAINT organizations_slug_check CHECK (slug ~ '^[a-z0-9](?:[a-z0-9]|-(?=[a-z0-9])){2,39}$'),
  ADD COLUMN personal boolean NOT NULL DEFAULT false;
UPDATE organizations SET slug = 'default' WHERE id = 'org_default';
CREATE UNIQUE INDEX organizations_slug_key ON organizations (slug);

ALTER TABLE workspaces
  ADD COLUMN slug text NOT NULL
    DEFAULT ('w-' || left(replace(gen_random_uuid()::text, '-', ''), 12))
    CONSTRAINT workspaces_slug_check CHECK (slug ~ '^[a-z0-9](?:[a-z0-9]|-(?=[a-z0-9])){2,39}$'),
  ADD COLUMN archived_at timestamptz;
UPDATE workspaces SET slug = 'default' WHERE id = 'ws_default';
CREATE UNIQUE INDEX workspaces_org_slug_key ON workspaces (org_id, slug);

ALTER TABLE users
  ADD COLUMN last_workspace_id text REFERENCES workspaces (id) ON DELETE SET NULL;

DO $$
BEGIN
  -- Every org the user belongs to, by org membership or through a workspace membership alone
  -- (v2 invites added only the latter, so those count as plain members), with the workspaces in
  -- it where the user has a role. An org with none of them still comes back, as one row.
  EXECUTE format($f$
    CREATE FUNCTION relay_my_orgs(p_user text)
      RETURNS TABLE (
        org_id text, org_slug text, org_name text, org_role text, personal boolean,
        workspace_id text, workspace_slug text, workspace_name text, workspace_role text,
        archived boolean, last_used boolean
      )
      LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, %I, pg_temp
    AS $body$
      WITH mine AS (
        SELECT om.org_id, om.role FROM org_memberships om WHERE om.user_id = p_user
        UNION
        SELECT w.org_id, 'member' FROM workspace_memberships wm
          JOIN workspaces w ON w.id = wm.workspace_id
         WHERE wm.user_id = p_user
           AND NOT EXISTS (
             SELECT 1 FROM org_memberships x WHERE x.user_id = p_user AND x.org_id = w.org_id)
      )
      SELECT o.id, o.slug, o.name, mine.role, o.personal,
             w.id, w.slug, w.name, wm.role, w.archived_at IS NOT NULL,
             w.id IS NOT NULL AND w.archived_at IS NULL AND w.id = u.last_workspace_id
        FROM mine
        JOIN organizations o ON o.id = mine.org_id
        JOIN users u ON u.id = p_user
        LEFT JOIN workspace_memberships wm ON wm.user_id = p_user
         AND wm.workspace_id IN (SELECT id FROM workspaces WHERE org_id = o.id)
        LEFT JOIN workspaces w ON w.id = wm.workspace_id
       ORDER BY o.name, o.id, w.name, w.id
    $body$
  $f$, current_schema());

  -- The org a slug names and the user's role in it, or no row when the user isn't an org
  -- member, so a stranger's slug reads as missing (D-V3-8).
  EXECUTE format($f$
    CREATE FUNCTION relay_org_access(p_user text, p_slug text)
      RETURNS TABLE (org_id text, org_slug text, org_name text, org_role text, personal boolean)
      LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, %I, pg_temp
    AS $body$
      SELECT o.id, o.slug, o.name, om.role, o.personal
        FROM organizations o
        JOIN org_memberships om ON om.org_id = o.id AND om.user_id = p_user
       WHERE o.slug = p_slug
    $body$
  $f$, current_schema());

  -- Whether a slug is in use: an org slug install-wide (it must be unique there, so that much is
  -- public), a workspace slug within its org, answered only to that org's owners and admins,
  -- the people who create workspaces; anyone else hears false. Yes or no only, so it can't list
  -- what exists, and an unknown kind is NULL rather than a guess.
  EXECUTE format($f$
    CREATE FUNCTION relay_slug_taken(p_user text, p_kind text, p_slug text, p_org_id text)
      RETURNS boolean
      LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, %I, pg_temp
    AS $body$
      SELECT CASE p_kind
        WHEN 'org' THEN EXISTS (SELECT 1 FROM organizations WHERE slug = p_slug)
        WHEN 'workspace' THEN EXISTS (
          SELECT 1 FROM workspaces WHERE org_id = p_org_id AND slug = p_slug)
          AND EXISTS (
            SELECT 1 FROM org_memberships
             WHERE user_id = p_user AND org_id = p_org_id AND role IN ('owner', 'admin'))
      END
    $body$
  $f$, current_schema());

  -- Remembers the workspace a user last acted in, only an active one they are a member of, and
  -- writes nothing when it is already the one remembered. A later removal or archive leaves the
  -- id behind; relay_my_orgs then marks nothing and the console falls back to the first active.
  EXECUTE format($f$
    CREATE FUNCTION relay_touch_workspace(p_user text, p_workspace text)
      RETURNS void
      LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, %I, pg_temp
    AS $body$
      UPDATE users SET last_workspace_id = p_workspace
       WHERE id = p_user
         AND last_workspace_id IS DISTINCT FROM p_workspace
         AND EXISTS (
           SELECT 1 FROM workspace_memberships m
             JOIN workspaces w ON w.id = m.workspace_id AND w.archived_at IS NULL
            WHERE m.user_id = p_user AND m.workspace_id = p_workspace)
    $body$
  $f$, current_schema());
END
$$;
REVOKE ALL ON FUNCTION relay_my_orgs(text) FROM PUBLIC;
REVOKE ALL ON FUNCTION relay_org_access(text, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION relay_slug_taken(text, text, text, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION relay_touch_workspace(text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION relay_my_orgs(text) TO relay_api;
GRANT EXECUTE ON FUNCTION relay_org_access(text, text) TO relay_api;
GRANT EXECUTE ON FUNCTION relay_slug_taken(text, text, text, text) TO relay_api;
GRANT EXECUTE ON FUNCTION relay_touch_workspace(text, text) TO relay_api;
