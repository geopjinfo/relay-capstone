-- Up Migration
-- REQ-730 (D-2142). Creating, renaming and archiving orgs and workspaces crosses the boundary the
-- api role's row policies draw around one workspace, so each change is an owner's function that
-- checks the caller's org role itself and touches only that org's rows. A slug already in use
-- raises unique_violation, which the api answers as slug_taken.
SET lock_timeout = '5s';

DO $$
BEGIN
  -- The org's workspaces for any org member, with member counts and the runs each started since
  -- the start of this UTC month; no rows for anyone else.
  EXECUTE format($f$
    CREATE FUNCTION relay_org_workspaces(p_user text, p_org_id text)
      RETURNS TABLE (
        id text, slug text, name text, members integer, runs_this_period integer,
        archived boolean, created_at timestamptz
      )
      LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, %I, pg_temp
    AS $body$
      SELECT w.id, w.slug, w.name,
             (SELECT count(*)::integer FROM workspace_memberships m WHERE m.workspace_id = w.id),
             (SELECT count(*)::integer FROM runs r
               WHERE r.workspace_id = w.id
                 AND r.created_at >= date_trunc('month', now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC'),
             w.archived_at IS NOT NULL, w.created_at
        FROM workspaces w
       WHERE w.org_id = p_org_id
         AND EXISTS (
           SELECT 1 FROM org_memberships om WHERE om.user_id = p_user AND om.org_id = p_org_id)
       ORDER BY w.name, w.id
    $body$
  $f$, current_schema());

  -- A new org with its first workspace, the caller owning both. The ids come from the api.
  EXECUTE format($f$
    CREATE FUNCTION relay_create_org(
      p_user text, p_org_id text, p_name text, p_slug text, p_workspace_id text
    ) RETURNS void
      LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, %I, pg_temp
    AS $body$
    BEGIN
      INSERT INTO organizations (id, name, slug) VALUES (p_org_id, p_name, p_slug);
      INSERT INTO org_memberships (user_id, org_id, role) VALUES (p_user, p_org_id, 'owner');
      INSERT INTO workspaces (id, org_id, name, slug)
        VALUES (p_workspace_id, p_org_id, 'Default workspace', 'default');
      INSERT INTO workspace_memberships (workspace_id, user_id, role)
        VALUES (p_workspace_id, p_user, 'owner');
    END
    $body$
  $f$, current_schema());

  -- A workspace in an org the caller owns or administers, owned by the caller; false when the
  -- caller has no such role there.
  EXECUTE format($f$
    CREATE FUNCTION relay_create_workspace(
      p_user text, p_org_id text, p_workspace_id text, p_name text, p_slug text
    ) RETURNS boolean
      LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, %I, pg_temp
    AS $body$
    BEGIN
      IF NOT EXISTS (
        SELECT 1 FROM org_memberships
         WHERE user_id = p_user AND org_id = p_org_id AND role IN ('owner', 'admin')
      ) THEN
        RETURN false;
      END IF;
      INSERT INTO workspaces (id, org_id, name, slug)
        VALUES (p_workspace_id, p_org_id, p_name, p_slug);
      INSERT INTO workspace_memberships (workspace_id, user_id, role)
        VALUES (p_workspace_id, p_user, 'owner');
      RETURN true;
    END
    $body$
  $f$, current_schema());

  -- Renames or re-slugs an org; a NULL leaves that field. False unless the caller owns or
  -- administers it.
  EXECUTE format($f$
    CREATE FUNCTION relay_update_org(p_user text, p_org_id text, p_name text, p_slug text)
      RETURNS boolean
      LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, %I, pg_temp
    AS $body$
      WITH changed AS (
        UPDATE organizations o
           SET name = COALESCE(p_name, o.name), slug = COALESCE(p_slug, o.slug)
         WHERE o.id = p_org_id
           AND EXISTS (
             SELECT 1 FROM org_memberships
              WHERE user_id = p_user AND org_id = p_org_id AND role IN ('owner', 'admin'))
        RETURNING 1)
      SELECT EXISTS (SELECT 1 FROM changed)
    $body$
  $f$, current_schema());

  -- Renames, re-slugs, archives or restores one workspace of an org the caller owns or
  -- administers, named by its slug; a NULL leaves that field. The workspace id, or NULL when
  -- there is no such workspace for this caller.
  EXECUTE format($f$
    CREATE FUNCTION relay_update_workspace(
      p_user text, p_org_id text, p_workspace_slug text, p_name text, p_slug text,
      p_archived boolean
    ) RETURNS text
      LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, %I, pg_temp
    AS $body$
      UPDATE workspaces w
         SET name = COALESCE(p_name, w.name),
             slug = COALESCE(p_slug, w.slug),
             archived_at = CASE
               WHEN p_archived IS NULL THEN w.archived_at
               WHEN p_archived THEN COALESCE(w.archived_at, now())
               ELSE NULL
             END
       WHERE w.org_id = p_org_id AND w.slug = p_workspace_slug
         AND EXISTS (
           SELECT 1 FROM org_memberships
            WHERE user_id = p_user AND org_id = p_org_id AND role IN ('owner', 'admin'))
      RETURNING w.id
    $body$
  $f$, current_schema());
END
$$;
REVOKE ALL ON FUNCTION relay_org_workspaces(text, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION relay_create_org(text, text, text, text, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION relay_create_workspace(text, text, text, text, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION relay_update_org(text, text, text, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION relay_update_workspace(text, text, text, text, text, boolean) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION relay_org_workspaces(text, text) TO relay_api;
GRANT EXECUTE ON FUNCTION relay_create_org(text, text, text, text, text) TO relay_api;
GRANT EXECUTE ON FUNCTION relay_create_workspace(text, text, text, text, text) TO relay_api;
GRANT EXECUTE ON FUNCTION relay_update_org(text, text, text, text) TO relay_api;
GRANT EXECUTE ON FUNCTION relay_update_workspace(text, text, text, text, text, boolean) TO relay_api;
