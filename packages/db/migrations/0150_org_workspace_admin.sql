-- Up Migration
-- REQ-730 (D-2142). Creating, renaming and archiving orgs and workspaces crosses the boundary the
-- api role's row policies draw around one workspace, so each change is an owner's function that
-- checks the caller's org role itself and touches only that org's rows. A slug already in use
-- raises unique_violation, which the api answers as slug_taken.
SET lock_timeout = '5s';

DO $$
BEGIN
  -- The org's workspaces for any org member, with member counts and the runs each started since
  -- the start of this UTC month; no rows for anyone else. One grouped pass over the month's runs,
  -- not one per workspace.
  EXECUTE format($f$
    CREATE FUNCTION relay_org_workspaces(p_user text, p_org_id text)
      RETURNS TABLE (
        id text, slug text, name text, members integer, runs_this_period integer,
        archived boolean, created_at timestamptz
      )
      LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, %I, pg_temp
    AS $body$
      WITH ws AS (
        SELECT w.* FROM workspaces w
         WHERE w.org_id = p_org_id
           AND EXISTS (
             SELECT 1 FROM org_memberships om WHERE om.user_id = p_user AND om.org_id = p_org_id)
      ), run_counts AS (
        SELECT r.workspace_id, count(*)::integer AS n FROM runs r
         WHERE r.workspace_id IN (SELECT id FROM ws)
           AND r.created_at >= date_trunc('month', now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC'
         GROUP BY r.workspace_id
      ), member_counts AS (
        SELECT m.workspace_id, count(*)::integer AS n FROM workspace_memberships m
         WHERE m.workspace_id IN (SELECT id FROM ws)
         GROUP BY m.workspace_id
      )
      SELECT w.id, w.slug, w.name, COALESCE(mc.n, 0), COALESCE(rc.n, 0),
             w.archived_at IS NOT NULL, w.created_at
        FROM ws w
        LEFT JOIN run_counts rc ON rc.workspace_id = w.id
        LEFT JOIN member_counts mc ON mc.workspace_id = w.id
       ORDER BY w.name, w.id
    $body$
  $f$, current_schema());

  -- A new org with its first workspace, the caller owning both, on the free plan. The ids come
  -- from the api. 'limit' when the caller already owns 20 orgs; the users row lock makes two
  -- creates by one person count in turn (lock order users, then the new rows).
  EXECUTE format($f$
    CREATE FUNCTION relay_create_org(
      p_user text, p_org_id text, p_name text, p_slug text, p_workspace_id text
    ) RETURNS text
      LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, %I, pg_temp
    AS $body$
    BEGIN
      PERFORM 1 FROM users WHERE id = p_user FOR NO KEY UPDATE;
      IF NOT FOUND THEN
        RETURN 'denied';
      END IF;
      IF (SELECT count(*) FROM org_memberships WHERE user_id = p_user AND role = 'owner') >= 20 THEN
        RETURN 'limit';
      END IF;
      INSERT INTO organizations (id, name, slug) VALUES (p_org_id, p_name, p_slug);
      -- Kept equal to PLAN_CATALOG's free plan; a test compares the two.
      INSERT INTO org_plans (org_id, plan_key, limits) VALUES (p_org_id, 'free', jsonb_build_object(
        'runs_per_month', 1000, 'steps_per_month', 20000, 'members', 3, 'workspaces', 1,
        'workflows', 10, 'storage_bytes', 1073741824, 'retention_days', 7, 'running_jobs', 2,
        'queued_jobs', 100));
      INSERT INTO org_memberships (user_id, org_id, role) VALUES (p_user, p_org_id, 'owner');
      INSERT INTO workspaces (id, org_id, name, slug)
        VALUES (p_workspace_id, p_org_id, 'Default workspace', 'default');
      INSERT INTO workspace_memberships (workspace_id, user_id, role)
        VALUES (p_workspace_id, p_user, 'owner');
      RETURN 'done';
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
      -- FOR SHARE holds the caller's role until the write commits, so a demotion waits for it.
      PERFORM 1 FROM org_memberships
       WHERE user_id = p_user AND org_id = p_org_id AND role IN ('owner', 'admin') FOR SHARE;
      IF NOT FOUND THEN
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
      LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, %I, pg_temp
    AS $body$
    BEGIN
      PERFORM 1 FROM org_memberships
       WHERE user_id = p_user AND org_id = p_org_id AND role IN ('owner', 'admin') FOR SHARE;
      IF NOT FOUND THEN
        RETURN false;
      END IF;
      UPDATE organizations o
         SET name = COALESCE(p_name, o.name), slug = COALESCE(p_slug, o.slug)
       WHERE o.id = p_org_id;
      RETURN FOUND;
    END
    $body$
  $f$, current_schema());

  -- Renames, re-slugs, archives or restores one workspace, named by its slug, of an org the
  -- caller owns or administers; a NULL leaves that field. 'denied' when there is no such
  -- workspace for this caller, 'last_active' when archiving would leave the org none active,
  -- 'default_workspace' for the install's default one.
  EXECUTE format($f$
    CREATE FUNCTION relay_update_workspace(
      p_user text, p_org_id text, p_workspace_slug text, p_name text, p_slug text,
      p_archived boolean
    ) RETURNS text
      LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, %I, pg_temp
    AS $body$
    BEGIN
      PERFORM 1 FROM org_memberships
       WHERE user_id = p_user AND org_id = p_org_id AND role IN ('owner', 'admin') FOR SHARE;
      IF NOT FOUND THEN
        RETURN 'denied';
      END IF;
      IF p_archived THEN
        -- The install's default workspace is where sign-in and single mode act (D-2007), so it
        -- is never archived.
        IF EXISTS (
          SELECT 1 FROM workspaces
           WHERE org_id = p_org_id AND slug = p_workspace_slug AND id = 'ws_default'
        ) THEN
          RETURN 'default_workspace';
        END IF;
        -- Lock the org's workspaces in id order so two archives can't each see the other active;
        -- NO KEY UPDATE leaves inserts that reference a workspace (runs, jobs) unblocked.
        PERFORM 1 FROM workspaces WHERE org_id = p_org_id ORDER BY id FOR NO KEY UPDATE;
        IF NOT EXISTS (
          SELECT 1 FROM workspaces
           WHERE org_id = p_org_id AND slug <> p_workspace_slug AND archived_at IS NULL
        ) AND EXISTS (
          SELECT 1 FROM workspaces
           WHERE org_id = p_org_id AND slug = p_workspace_slug AND archived_at IS NULL
        ) THEN
          RETURN 'last_active';
        END IF;
      END IF;
      UPDATE workspaces w
         SET name = COALESCE(p_name, w.name),
             slug = COALESCE(p_slug, w.slug),
             archived_at = CASE
               WHEN p_archived IS NULL THEN w.archived_at
               WHEN p_archived THEN COALESCE(w.archived_at, now())
               ELSE NULL
             END
       WHERE w.org_id = p_org_id AND w.slug = p_workspace_slug;
      RETURN CASE WHEN FOUND THEN 'done' ELSE 'denied' END;
    END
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
