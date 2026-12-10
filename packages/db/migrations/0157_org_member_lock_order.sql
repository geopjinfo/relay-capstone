-- Up Migration
-- REQ-733 (D-2212). Member changes take their locks in the order account deletion does (REQ-726):
-- workspace member advisory locks in workspace id order before any row, then users rows, then the
-- org. 0148 locked no users or org row, so a transfer to someone deleting their account at the
-- same moment could commit after the deletion checked their orgs and leave an org with no owner.
-- The org and workspace writes lock the caller's users row first for the same reason: a rename
-- holding the caller's membership row while their account is deleted would deadlock otherwise.
--
-- Order in every function here: the per-org, per-target advisory lock (only these functions take
-- it, so it stays first), the org's workspace member locks in id order (not for a transfer, which
-- writes no workspace roles), the caller's and the target's users rows in id order, their
-- org_memberships rows in user id order, the organizations row, then everything they write. The
-- org row comes after the membership rows because org renames hold the caller's membership row
-- before the org row (0144).
SET lock_timeout = '5s';

DO $$
BEGIN
  -- Changes another member's org role (never to or from owner) and, when p_workspaces is not
  -- NULL, sets their roles in the org's workspaces to exactly that list. Answers 'done',
  -- 'denied' (the caller is no owner or admin), 'not_member', 'protected' (the target is the
  -- owner or the caller), 'invalid_workspace' (a workspace outside the org, or one twice) or
  -- 'last_owner' (the change would leave a workspace with no owner).
  EXECUTE format($f$
    CREATE OR REPLACE FUNCTION relay_update_org_member(
      p_user text, p_org_id text, p_target text, p_org_role text, p_workspaces jsonb
    ) RETURNS text
      LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, %I, pg_temp
    AS $body$
    DECLARE
      v_caller text;
      v_target text;
      v_ws text;
      v_constraint text;
    BEGIN
      IF p_target = p_user THEN
        RETURN 'protected';
      END IF;
      IF p_org_role IS NOT NULL AND p_org_role NOT IN ('admin', 'member') THEN
        RAISE EXCEPTION 'org role %% can not be granted here', p_org_role USING ERRCODE = '22023';
      END IF;
      -- First, before any row is read: every change to one person in one org queues here, a
      -- workspace-only member (no org row to lock) included, so the roles read next are current.
      PERFORM pg_advisory_xact_lock(hashtextextended('relay.org_member:' || p_org_id || ':' || p_target, 0));
      -- Then the order account deletion takes (D-2212): every workspace member lock of the org in
      -- id order, the two users rows in id order, and after the org_memberships rows, the org row.
      FOR v_ws IN SELECT id FROM workspaces WHERE org_id = p_org_id ORDER BY id LOOP
        PERFORM pg_advisory_xact_lock(hashtextextended('relay.members:' || v_ws, 0));
      END LOOP;
      PERFORM 1 FROM users WHERE id IN (p_user, p_target) ORDER BY id FOR NO KEY UPDATE;
      SELECT max(role) FILTER (WHERE user_id = p_user), max(role) FILTER (WHERE user_id = p_target)
        INTO v_caller, v_target
        FROM (SELECT user_id, role FROM org_memberships
               WHERE org_id = p_org_id AND user_id IN (p_user, p_target)
               ORDER BY user_id FOR UPDATE) locked;
      PERFORM 1 FROM organizations WHERE id = p_org_id FOR NO KEY UPDATE;
      IF v_caller IS NULL OR v_caller NOT IN ('owner', 'admin') THEN
        RETURN 'denied';
      END IF;
      IF v_target IS NULL AND EXISTS (
        SELECT 1 FROM workspace_memberships m JOIN workspaces w ON w.id = m.workspace_id
         WHERE w.org_id = p_org_id AND m.user_id = p_target)
      THEN
        v_target := 'member';
      END IF;
      IF v_target IS NULL THEN
        RETURN 'not_member';
      END IF;
      IF v_target = 'owner' THEN
        RETURN 'protected';
      END IF;
      IF p_workspaces IS NOT NULL THEN
        IF (SELECT count(*) FROM jsonb_array_elements(p_workspaces)) <>
           (SELECT count(DISTINCT e->>'workspace_id') FROM jsonb_array_elements(p_workspaces) e)
           OR EXISTS (
             SELECT 1 FROM jsonb_array_elements(p_workspaces) e
              WHERE NOT EXISTS (
                SELECT 1 FROM workspaces w
                 WHERE w.id = e->>'workspace_id' AND w.org_id = p_org_id))
        THEN
          RETURN 'invalid_workspace';
        END IF;
        BEGIN
          -- A workspace they lose takes their keys and remembered pick with it, as removal does.
          WITH dropped AS (
            DELETE FROM workspace_memberships m
             USING workspaces w
             WHERE w.id = m.workspace_id AND w.org_id = p_org_id AND m.user_id = p_target
               AND NOT EXISTS (
                 SELECT 1 FROM jsonb_array_elements(p_workspaces) e
                  WHERE e->>'workspace_id' = m.workspace_id)
            RETURNING m.workspace_id)
          UPDATE api_keys k SET revoked_at = now()
           WHERE k.workspace_id IN (SELECT workspace_id FROM dropped)
             AND k.created_by_user_id = p_target AND k.revoked_at IS NULL;
          UPDATE users SET last_workspace_id = NULL
           WHERE id = p_target
             AND last_workspace_id IN (
               SELECT w.id FROM workspaces w
                WHERE w.org_id = p_org_id
                  AND NOT EXISTS (
                    SELECT 1 FROM jsonb_array_elements(p_workspaces) e
                     WHERE e->>'workspace_id' = w.id));
          INSERT INTO workspace_memberships (workspace_id, user_id, role)
          SELECT e->>'workspace_id', p_target, e->>'role'
            FROM jsonb_array_elements(p_workspaces) e
          ON CONFLICT (workspace_id, user_id) DO UPDATE
            SET role = EXCLUDED.role, updated_at = now()
            WHERE workspace_memberships.role IS DISTINCT FROM EXCLUDED.role;
        EXCEPTION WHEN check_violation THEN
          -- 0043's trigger raises with no constraint name: this would leave a workspace with no
          -- owner. A named CHECK failing is a real error and stays one.
          GET STACKED DIAGNOSTICS v_constraint = CONSTRAINT_NAME;
          IF v_constraint <> '' THEN
            RAISE;
          END IF;
          RETURN 'last_owner';
        END;
      END IF;
      IF p_org_role IS NOT NULL THEN
        INSERT INTO org_memberships (user_id, org_id, role) VALUES (p_target, p_org_id, p_org_role)
        ON CONFLICT (user_id, org_id) DO UPDATE SET role = EXCLUDED.role
          WHERE org_memberships.role <> EXCLUDED.role;
      END IF;
      RETURN 'done';
    END
    $body$
  $f$, current_schema());

  -- Removes a member from the org: their org role, their roles in every workspace of the org
  -- (their workflow and project grants go with them), and the API keys they made there, which
  -- are revoked. A member may remove themselves (leave); anyone else needs an owner or admin.
  -- The owner is never removed: they transfer the org first. Nothing is reassigned silently:
  -- removing the only owner of a workspace is refused until it has another. Answers 'done',
  -- 'denied', 'not_member', 'protected' (the target owns the org) or 'last_owner' (a workspace
  -- would have no owner).
  EXECUTE format($f$
    CREATE OR REPLACE FUNCTION relay_remove_org_member(p_user text, p_org_id text, p_target text)
      RETURNS text
      LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, %I, pg_temp
    AS $body$
    DECLARE
      v_caller text;
      v_target text;
      v_ws text;
    BEGIN
      -- First, before any row is read: every change to one person in one org queues here, a
      -- workspace-only member (no org row to lock) included, so the roles read next are current.
      PERFORM pg_advisory_xact_lock(hashtextextended('relay.org_member:' || p_org_id || ':' || p_target, 0));
      -- Then the order account deletion takes (D-2212): every workspace member lock of the org in
      -- id order, the two users rows in id order, and after the org_memberships rows, the org row.
      FOR v_ws IN SELECT id FROM workspaces WHERE org_id = p_org_id ORDER BY id LOOP
        PERFORM pg_advisory_xact_lock(hashtextextended('relay.members:' || v_ws, 0));
      END LOOP;
      PERFORM 1 FROM users WHERE id IN (p_user, p_target) ORDER BY id FOR NO KEY UPDATE;
      SELECT max(role) FILTER (WHERE user_id = p_user), max(role) FILTER (WHERE user_id = p_target)
        INTO v_caller, v_target
        FROM (SELECT user_id, role FROM org_memberships
               WHERE org_id = p_org_id AND user_id IN (p_user, p_target)
               ORDER BY user_id FOR UPDATE) locked;
      PERFORM 1 FROM organizations WHERE id = p_org_id FOR NO KEY UPDATE;
      IF v_target IS NULL AND EXISTS (
        SELECT 1 FROM workspace_memberships m JOIN workspaces w ON w.id = m.workspace_id
         WHERE w.org_id = p_org_id AND m.user_id = p_target)
      THEN
        v_target := 'member';
      END IF;
      -- Leaving needs only membership, a workspace-only one included.
      IF p_target = p_user THEN
        v_caller := v_target;
      END IF;
      IF v_caller IS NULL OR (p_target <> p_user AND v_caller NOT IN ('owner', 'admin')) THEN
        RETURN 'denied';
      END IF;
      IF v_target IS NULL THEN
        RETURN 'not_member';
      END IF;
      IF v_target = 'owner' THEN
        RETURN 'protected';
      END IF;
      -- Nothing is reassigned behind anyone's back: a workspace they own alone needs another
      -- owner first, which the caller gives it through a member update.
      IF EXISTS (
        SELECT 1 FROM workspace_memberships m
          JOIN workspaces w ON w.id = m.workspace_id
         WHERE w.org_id = p_org_id AND m.user_id = p_target AND m.role = 'owner'
           AND NOT EXISTS (
             SELECT 1 FROM workspace_memberships o
              WHERE o.workspace_id = m.workspace_id AND o.role = 'owner'
                AND o.user_id <> p_target))
      THEN
        RETURN 'last_owner';
      END IF;
      DELETE FROM workspace_memberships m
       USING workspaces w
       WHERE w.id = m.workspace_id AND w.org_id = p_org_id AND m.user_id = p_target;
      UPDATE api_keys k SET revoked_at = now()
        FROM workspaces w
       WHERE w.id = k.workspace_id AND w.org_id = p_org_id
         AND k.created_by_user_id = p_target AND k.revoked_at IS NULL;
      UPDATE users u SET last_workspace_id = NULL
        FROM workspaces w
       WHERE u.id = p_target AND w.id = u.last_workspace_id AND w.org_id = p_org_id;
      DELETE FROM org_memberships WHERE org_id = p_org_id AND user_id = p_target;
      RETURN 'done';
    END
    $body$
  $f$, current_schema());

  -- Hands the org to another member: they become its owner and the caller an admin. Answers
  -- 'done', 'denied' (the caller doesn't own the org), 'not_member' or 'protected' (the caller
  -- named themselves).
  EXECUTE format($f$
    CREATE OR REPLACE FUNCTION relay_transfer_org(p_user text, p_org_id text, p_target text)
      RETURNS text
      LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, %I, pg_temp
    AS $body$
    DECLARE
      v_caller text;
      v_target text;
    BEGIN
      IF p_target = p_user THEN
        RETURN 'protected';
      END IF;
      -- First, before any row is read: every change to one person in one org queues here, a
      -- workspace-only member (no org row to lock) included, so the roles read next are current.
      PERFORM pg_advisory_xact_lock(hashtextextended('relay.org_member:' || p_org_id || ':' || p_target, 0));
      -- Then the order account deletion takes (D-2212): the two users rows in id order and, after
      -- the org_memberships rows, the org row. A transfer writes no workspace roles.
      PERFORM 1 FROM users WHERE id IN (p_user, p_target) ORDER BY id FOR NO KEY UPDATE;
      SELECT max(role) FILTER (WHERE user_id = p_user), max(role) FILTER (WHERE user_id = p_target)
        INTO v_caller, v_target
        FROM (SELECT user_id, role FROM org_memberships
               WHERE org_id = p_org_id AND user_id IN (p_user, p_target)
               ORDER BY user_id FOR UPDATE) locked;
      PERFORM 1 FROM organizations WHERE id = p_org_id FOR NO KEY UPDATE;
      IF v_caller IS DISTINCT FROM 'owner' THEN
        RETURN 'denied';
      END IF;
      IF v_target IS NULL AND EXISTS (
        SELECT 1 FROM workspace_memberships m JOIN workspaces w ON w.id = m.workspace_id
         WHERE w.org_id = p_org_id AND m.user_id = p_target)
      THEN
        v_target := 'member';
      END IF;
      IF v_target IS NULL THEN
        RETURN 'not_member';
      END IF;
      INSERT INTO org_memberships (user_id, org_id, role) VALUES (p_target, p_org_id, 'owner')
      ON CONFLICT (user_id, org_id) DO UPDATE SET role = 'owner';
      UPDATE org_memberships SET role = 'admin' WHERE org_id = p_org_id AND user_id = p_user;
      RETURN 'done';
    END
    $body$
  $f$, current_schema());

  -- The org and workspace writes of 0149 with the caller's users row locked first (D-2212).
  EXECUTE format($f$
    CREATE OR REPLACE FUNCTION relay_create_workspace(
      p_user text, p_org_id text, p_workspace_id text, p_name text, p_slug text
    ) RETURNS boolean
      LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, %I, pg_temp
    AS $body$
    BEGIN
      -- The caller's users row first, where account deletion starts (D-2212), so deleting their
      -- account and this change queue instead of deadlocking on their membership row.
      PERFORM 1 FROM users WHERE id = p_user FOR NO KEY UPDATE;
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
      -- The caller's users row first, where account deletion starts (D-2212), so deleting their
      -- account and this change queue instead of deadlocking on their membership row.
      PERFORM 1 FROM users WHERE id = p_user FOR NO KEY UPDATE;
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
      -- The caller's users row first, where account deletion starts (D-2212), so deleting their
      -- account and this change queue instead of deadlocking on their membership row.
      PERFORM 1 FROM users WHERE id = p_user FOR NO KEY UPDATE;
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
