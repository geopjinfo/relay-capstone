-- Up Migration
-- REQ-707 (D-2211). A re-slugged org or workspace keeps answering to its old slug for 30 days, so
-- bookmarks and shared console links still land, and nobody else can take that slug meanwhile.
-- Slugs stay names for routes and display: every lookup still checks the caller's membership.
SET lock_timeout = '5s';

-- The foreign keys below lock both tables; take them in the order requests do (0143).
LOCK TABLE workspaces, organizations IN SHARE ROW EXCLUSIVE MODE;

CREATE TABLE slug_redirects (
  org_id            text NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  kind              text NOT NULL CHECK (kind IN ('org', 'workspace')),
  old_slug          text NOT NULL,
  -- Not workspace_id: the api holds no grant here, only owner's functions read it, and they
  -- find rows by org, so it is an org table to the REQ-703 lint (D-2211).
  target_workspace  text REFERENCES workspaces (id) ON DELETE CASCADE,
  expires_at        timestamptz NOT NULL,
  PRIMARY KEY (org_id, kind, old_slug),
  CHECK ((kind = 'workspace') = (target_workspace IS NOT NULL))
);
-- An org slug held by a redirect is looked up install-wide, by slug.
CREATE INDEX slug_redirects_org_slug ON slug_redirects (old_slug) WHERE kind = 'org';
CREATE INDEX slug_redirects_workspace ON slug_redirects (target_workspace)
  WHERE target_workspace IS NOT NULL;
ALTER TABLE slug_redirects ENABLE ROW LEVEL SECURITY;
-- The api holds no grant on it; the policy is the REQ-703 rule for org tables all the same.
CREATE POLICY slug_redirects_api_org ON slug_redirects AS RESTRICTIVE TO relay_api
  USING (org_id IN (SELECT workspaces.org_id FROM workspaces
                    WHERE workspaces.id = current_setting('relay.workspace_id', true)))
  WITH CHECK (org_id IN (SELECT workspaces.org_id FROM workspaces
                         WHERE workspaces.id = current_setting('relay.workspace_id', true)));

DO $$
BEGIN
  -- Serialises everything that writes or claims one slug: an org slug install-wide, a workspace
  -- slug inside its org. Callers take a pair in sorted order, so two swaps can't deadlock.
  EXECUTE format($f$
    CREATE FUNCTION relay_lock_slug(p_kind text, p_org_id text, p_slug text) RETURNS void
      LANGUAGE sql VOLATILE SET search_path = pg_catalog, %I, pg_temp
    AS $body$
      SELECT pg_advisory_xact_lock(hashtextextended(
        CASE p_kind WHEN 'org' THEN 'relay.org_slug:' || p_slug
                    ELSE 'relay.ws_slug:' || p_org_id || ':' || p_slug END, 0))
    $body$
  $f$, current_schema());

  -- A slug another org's live redirect holds raises the same unique_violation a taken slug does,
  -- so the api answers both as slug_taken.
  EXECUTE format($f$
    CREATE FUNCTION relay_check_slug_free(p_kind text, p_org_id text, p_slug text) RETURNS void
      LANGUAGE plpgsql VOLATILE SET search_path = pg_catalog, %I, pg_temp
    AS $body$
    BEGIN
      IF p_kind = 'org' AND EXISTS (
        SELECT 1 FROM slug_redirects
         WHERE kind = 'org' AND old_slug = p_slug AND org_id <> p_org_id AND expires_at > now()
      ) THEN
        RAISE EXCEPTION 'org slug %% is held by a redirect', p_slug
          USING ERRCODE = 'unique_violation', CONSTRAINT = 'organizations_slug_key';
      END IF;
      IF p_kind = 'workspace' AND EXISTS (
        SELECT 1 FROM slug_redirects
         WHERE kind = 'workspace' AND org_id = p_org_id AND old_slug = p_slug
           AND expires_at > now()
      ) THEN
        RAISE EXCEPTION 'workspace slug %% is held by a redirect', p_slug
          USING ERRCODE = 'unique_violation', CONSTRAINT = 'workspaces_org_slug_key';
      END IF;
    END
    $body$
  $f$, current_schema());

  -- As 0143's, plus an org's live old slug, when no org holds that slug now.
  EXECUTE format($f$
    CREATE OR REPLACE FUNCTION relay_org_access(p_user text, p_slug text)
      RETURNS TABLE (org_id text, org_slug text, org_name text, org_role text, personal boolean)
      LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, %I, pg_temp
    AS $body$
      SELECT o.id, o.slug, o.name, om.role, o.personal
        FROM organizations o
        JOIN org_memberships om ON om.org_id = o.id AND om.user_id = p_user
       WHERE o.slug = p_slug
          OR (NOT EXISTS (SELECT 1 FROM organizations WHERE slug = p_slug)
              AND o.id = (SELECT r.org_id FROM slug_redirects r
                           WHERE r.kind = 'org' AND r.old_slug = p_slug
                             AND r.expires_at > now()))
    $body$
  $f$, current_schema());

  -- As 0143's; a slug a live redirect holds is taken too, except an org's own old slug.
  EXECUTE format($f$
    CREATE OR REPLACE FUNCTION relay_slug_taken(
      p_user text, p_kind text, p_slug text, p_org_id text
    ) RETURNS boolean
      LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, %I, pg_temp
    AS $body$
      SELECT CASE p_kind
        WHEN 'org' THEN EXISTS (SELECT 1 FROM organizations WHERE slug = p_slug)
          OR EXISTS (
            SELECT 1 FROM slug_redirects
             WHERE kind = 'org' AND old_slug = p_slug AND expires_at > now()
               AND org_id IS DISTINCT FROM p_org_id)
        WHEN 'workspace' THEN (
          EXISTS (SELECT 1 FROM workspaces WHERE org_id = p_org_id AND slug = p_slug)
          OR EXISTS (
            SELECT 1 FROM slug_redirects
             WHERE kind = 'workspace' AND org_id = p_org_id AND old_slug = p_slug
               AND expires_at > now()))
          AND EXISTS (
            SELECT 1 FROM org_memberships
             WHERE user_id = p_user AND org_id = p_org_id AND role IN ('owner', 'admin'))
      END
    $body$
  $f$, current_schema());

  -- As 0144's, with the slug locked and checked against redirects before the insert.
  EXECUTE format($f$
    CREATE OR REPLACE FUNCTION relay_create_org(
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
      PERFORM relay_lock_slug('org', NULL, p_slug);
      PERFORM relay_check_slug_free('org', p_org_id, p_slug);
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

  EXECUTE format($f$
    CREATE OR REPLACE FUNCTION relay_create_workspace(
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
      PERFORM relay_lock_slug('workspace', p_org_id, p_slug);
      PERFORM relay_check_slug_free('workspace', p_org_id, p_slug);
      INSERT INTO workspaces (id, org_id, name, slug)
        VALUES (p_workspace_id, p_org_id, p_name, p_slug);
      INSERT INTO workspace_memberships (workspace_id, user_id, role)
        VALUES (p_workspace_id, p_user, 'owner');
      RETURN true;
    END
    $body$
  $f$, current_schema());

  -- As 0144's. A new slug leaves the old one as a 30-day redirect; taking back an own old slug
  -- drops that redirect. Expired redirects of the org are cleared on the way.
  EXECUTE format($f$
    CREATE OR REPLACE FUNCTION relay_update_org(
      p_user text, p_org_id text, p_name text, p_slug text
    ) RETURNS boolean
      LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, %I, pg_temp
    AS $body$
    DECLARE
      v_old text;
      v_lock text;
    BEGIN
      PERFORM 1 FROM org_memberships
       WHERE user_id = p_user AND org_id = p_org_id AND role IN ('owner', 'admin') FOR SHARE;
      IF NOT FOUND THEN
        RETURN false;
      END IF;
      SELECT slug INTO v_old FROM organizations WHERE id = p_org_id FOR NO KEY UPDATE;
      IF NOT FOUND THEN
        RETURN false;
      END IF;
      IF p_slug IS NOT NULL AND p_slug <> v_old THEN
        FOR v_lock IN SELECT s FROM unnest(ARRAY[v_old, p_slug]) s ORDER BY s LOOP
          PERFORM relay_lock_slug('org', NULL, v_lock);
        END LOOP;
        PERFORM relay_check_slug_free('org', p_org_id, p_slug);
        DELETE FROM slug_redirects
         WHERE org_id = p_org_id AND kind = 'org'
           AND (old_slug = p_slug OR expires_at <= now());
        INSERT INTO slug_redirects (org_id, kind, old_slug, expires_at)
          VALUES (p_org_id, 'org', v_old, now() + interval '30 days')
          ON CONFLICT (org_id, kind, old_slug) DO UPDATE SET expires_at = EXCLUDED.expires_at;
      END IF;
      UPDATE organizations o
         SET name = COALESCE(p_name, o.name), slug = COALESCE(p_slug, o.slug)
       WHERE o.id = p_org_id;
      RETURN FOUND;
    END
    $body$
  $f$, current_schema());

  -- As 0144's, with the workspace named by its slug or a live old slug, and a re-slug leaving a
  -- 30-day redirect like an org's. It clears only expired rows for the two slugs it has locked,
  -- since renames of different workspaces in one org run side by side.
  EXECUTE format($f$
    CREATE OR REPLACE FUNCTION relay_update_workspace(
      p_user text, p_org_id text, p_workspace_slug text, p_name text, p_slug text,
      p_archived boolean
    ) RETURNS text
      LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, %I, pg_temp
    AS $body$
    DECLARE
      v_id text;
      v_old text;
      v_lock text;
    BEGIN
      PERFORM 1 FROM org_memberships
       WHERE user_id = p_user AND org_id = p_org_id AND role IN ('owner', 'admin') FOR SHARE;
      IF NOT FOUND THEN
        RETURN 'denied';
      END IF;
      SELECT id INTO v_id FROM workspaces WHERE org_id = p_org_id AND slug = p_workspace_slug;
      IF v_id IS NULL THEN
        SELECT target_workspace INTO v_id FROM slug_redirects
         WHERE org_id = p_org_id AND kind = 'workspace' AND old_slug = p_workspace_slug
           AND expires_at > now();
      END IF;
      IF v_id IS NULL THEN
        RETURN 'denied';
      END IF;
      IF p_archived THEN
        -- The install's default workspace is where sign-in and single mode act (D-2007), so it
        -- is never archived.
        IF v_id = 'ws_default' THEN
          RETURN 'default_workspace';
        END IF;
        -- Lock the org's workspaces in id order so two archives can't each see the other active;
        -- NO KEY UPDATE leaves inserts that reference a workspace (runs, jobs) unblocked.
        PERFORM 1 FROM workspaces WHERE org_id = p_org_id ORDER BY id FOR NO KEY UPDATE;
        IF NOT EXISTS (
          SELECT 1 FROM workspaces
           WHERE org_id = p_org_id AND id <> v_id AND archived_at IS NULL
        ) AND EXISTS (
          SELECT 1 FROM workspaces WHERE id = v_id AND archived_at IS NULL
        ) THEN
          RETURN 'last_active';
        END IF;
      ELSE
        PERFORM 1 FROM workspaces WHERE id = v_id FOR NO KEY UPDATE;
      END IF;
      SELECT slug INTO v_old FROM workspaces WHERE id = v_id;
      IF p_slug IS NOT NULL AND p_slug <> v_old THEN
        FOR v_lock IN SELECT s FROM unnest(ARRAY[v_old, p_slug]) s ORDER BY s LOOP
          PERFORM relay_lock_slug('workspace', p_org_id, v_lock);
        END LOOP;
        DELETE FROM slug_redirects
         WHERE org_id = p_org_id AND kind = 'workspace'
           AND old_slug IN (v_old, p_slug)
           AND ((old_slug = p_slug AND target_workspace = v_id) OR expires_at <= now());
        PERFORM relay_check_slug_free('workspace', p_org_id, p_slug);
        INSERT INTO slug_redirects (org_id, kind, old_slug, target_workspace, expires_at)
          VALUES (p_org_id, 'workspace', v_old, v_id, now() + interval '30 days')
          ON CONFLICT (org_id, kind, old_slug) DO UPDATE
            SET target_workspace = EXCLUDED.target_workspace, expires_at = EXCLUDED.expires_at;
      END IF;
      UPDATE workspaces w
         SET name = COALESCE(p_name, w.name),
             slug = COALESCE(p_slug, w.slug),
             archived_at = CASE
               WHEN p_archived IS NULL THEN w.archived_at
               WHEN p_archived THEN COALESCE(w.archived_at, now())
               ELSE NULL
             END
       WHERE w.id = v_id;
      RETURN CASE WHEN FOUND THEN 'done' ELSE 'denied' END;
    END
    $body$
  $f$, current_schema());
END
$$;
REVOKE ALL ON FUNCTION relay_lock_slug(text, text, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION relay_check_slug_free(text, text, text) FROM PUBLIC;

