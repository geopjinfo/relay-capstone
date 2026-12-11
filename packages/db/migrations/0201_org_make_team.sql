-- Up Migration
-- REQ-734 (D-2501). A personal org can become a team by clearing organizations.personal,
-- either through the org update route or by creating its first invite. The api role still writes
-- through owner's functions only; no table grant changes.
SET lock_timeout = '5s';

-- The api calls the one signature that carries p_personal; the old one goes, as 0175 did.
DROP FUNCTION relay_update_org(text, text, text, text);

DO $$
BEGIN
  -- Renames, re-slugs or clears an org's personal marker. Clearing it is owner-only and one-way.
  EXECUTE format($f$
    CREATE FUNCTION relay_update_org(
      p_user text, p_org_id text, p_name text, p_slug text, p_personal boolean
    ) RETURNS boolean
      LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, %I, pg_temp
    AS $body$
    DECLARE
      v_old text;
      v_lock text;
      v_role text;
      v_was_personal boolean;
      v_done boolean;
      v_audit_workspace text;
    BEGIN
      IF p_personal IS TRUE THEN
        RAISE EXCEPTION 'personal can only be cleared' USING ERRCODE = '22023';
      END IF;
      -- The caller's users row first, where account deletion starts (D-2212), so deleting their
      -- account and this change queue instead of deadlocking on their membership row.
      PERFORM 1 FROM users WHERE id = p_user FOR NO KEY UPDATE;
      SELECT role INTO v_role FROM org_memberships
       WHERE user_id = p_user AND org_id = p_org_id AND role IN ('owner', 'admin') FOR SHARE;
      IF v_role IS NULL THEN
        RETURN false;
      END IF;
      IF p_personal IS FALSE AND v_role <> 'owner' THEN
        RETURN false;
      END IF;
      SELECT slug, personal INTO v_old, v_was_personal FROM organizations WHERE id = p_org_id FOR NO KEY UPDATE;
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
         SET name = COALESCE(p_name, o.name),
             slug = COALESCE(p_slug, o.slug),
             personal = CASE WHEN p_personal IS FALSE THEN false ELSE o.personal END
       WHERE o.id = p_org_id;
      v_done := FOUND;
      -- Only the move from personal to team is audited; plain renames stay as 0157 left them.
      IF p_personal IS FALSE AND v_was_personal THEN
        SELECT id INTO v_audit_workspace FROM workspaces
         WHERE org_id = p_org_id AND archived_at IS NULL ORDER BY created_at, id LIMIT 1;
        IF v_audit_workspace IS NOT NULL THEN
          INSERT INTO audit_events (
            workspace_id, actor_type, actor_id, channel, area, action, target_type, target_id,
            outcome, summary
          ) VALUES (
            v_audit_workspace, 'user', p_user, 'console', 'members', 'org_made_team',
            'organization', p_org_id, 'success',
            jsonb_strip_nulls(jsonb_build_object('name', p_name, 'slug', p_slug, 'personal', false))
          );
        END IF;
      END IF;
      RETURN v_done;
    END
    $body$
  $f$, current_schema());

  -- Creating an invite also makes a personal org a team, so no org with another person pending is
  -- shown as personal. This keeps 0194's invite rules and writes the audit row in the same commit.
  EXECUTE format($f$
    CREATE OR REPLACE FUNCTION relay_create_org_invite(
      p_user text, p_org_id text, p_id text, p_email text, p_org_role text, p_workspaces jsonb,
      p_expires_at timestamptz
    ) RETURNS text
      LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, %I, pg_temp
    AS $body$
    DECLARE
      v_email text := lower(btrim(p_email));
      v_role text;
      v_was_personal boolean;
      v_audit_workspace text;
    BEGIN
      IF p_org_role NOT IN ('admin', 'member') THEN
        RAISE EXCEPTION 'org role %% can not be granted here', p_org_role USING ERRCODE = '22023';
      END IF;
      IF jsonb_typeof(p_workspaces) <> 'array' THEN
        RAISE EXCEPTION 'workspaces must be an array' USING ERRCODE = '22023';
      END IF;
      -- First, before any row lock (D-2212's rule: never wait on an advisory lock while holding
      -- a row): one invite write per org at a time, so the limits hold and two admins inviting
      -- one address replace rather than collide on org_invites_open_key.
      PERFORM pg_advisory_xact_lock(hashtextextended('relay.org_invites:' || p_org_id, 0));
      -- Then the caller's users row and membership row, as every org write takes them (0144).
      v_role := relay_org_role_locked(p_user, p_org_id);
      IF v_role IS NULL OR v_role NOT IN ('owner', 'admin') THEN
        RETURN 'denied';
      END IF;
      IF (SELECT count(*) FROM jsonb_array_elements(p_workspaces)) <>
         (SELECT count(DISTINCT e->>'workspace_id') FROM jsonb_array_elements(p_workspaces) e)
         OR EXISTS (
           SELECT 1 FROM jsonb_array_elements(p_workspaces) e
            WHERE e->>'role' IS NULL
               OR e->>'role' NOT IN ('owner', 'admin', 'editor', 'approver', 'viewer')
               OR NOT EXISTS (
                 SELECT 1 FROM workspaces w
                  WHERE w.id = e->>'workspace_id' AND w.org_id = p_org_id
                    AND w.archived_at IS NULL))
      THEN
        RETURN 'invalid_workspace';
      END IF;
      IF EXISTS (
        SELECT 1 FROM users u
         WHERE lower(u.email) = v_email
           AND (EXISTS (SELECT 1 FROM org_memberships om
                         WHERE om.user_id = u.id AND om.org_id = p_org_id)
                OR EXISTS (SELECT 1 FROM workspace_memberships m
                             JOIN workspaces w ON w.id = m.workspace_id
                            WHERE m.user_id = u.id AND w.org_id = p_org_id)))
      THEN
        RETURN 'member';
      END IF;
      -- Bounds the mail one org can send: open invites (the one this replaces doesn't count), and
      -- invites made in the last hour, revoked or not, so revoke-and-resend can't send without
      -- limit. Checked before anything is written, so a refusal leaves the open invite alone.
      IF (SELECT count(*) FROM org_invites
           WHERE org_id = p_org_id AND accepted_at IS NULL AND revoked_at IS NULL
             AND expires_at > now() AND email <> v_email) >= 200
         OR (SELECT count(*) FROM org_invites
              WHERE org_id = p_org_id AND created_at > now() - interval '1 hour') >= 100
      THEN
        RETURN 'too_many';
      END IF;
      -- Only a personal org's row is locked and changed, so invites to a team never wait on a rename.
      UPDATE organizations SET personal = false WHERE id = p_org_id AND personal
        RETURNING true INTO v_was_personal;
      UPDATE org_invites SET revoked_at = now()
       WHERE org_id = p_org_id AND email = v_email
         AND accepted_at IS NULL AND revoked_at IS NULL;
      INSERT INTO org_invites (id, org_id, email, org_role, workspaces, invited_by, expires_at)
      VALUES (p_id, p_org_id, v_email, p_org_role,
              COALESCE((SELECT jsonb_agg(jsonb_build_object('workspace_id', e->>'workspace_id',
                                                            'role', e->>'role')
                                         ORDER BY e->>'workspace_id')
                          FROM jsonb_array_elements(p_workspaces) e), '[]'::jsonb),
              p_user, p_expires_at);
      IF v_was_personal IS TRUE THEN
        SELECT id INTO v_audit_workspace FROM workspaces
         WHERE org_id = p_org_id AND archived_at IS NULL ORDER BY created_at, id LIMIT 1;
        IF v_audit_workspace IS NOT NULL THEN
          INSERT INTO audit_events (
            workspace_id, actor_type, actor_id, channel, area, action, target_type, target_id,
            outcome, summary
          ) VALUES (
            v_audit_workspace, 'user', p_user, 'console', 'members', 'org_made_team',
            'organization', p_org_id, 'success', jsonb_build_object('personal', false)
          );
        END IF;
      END IF;
      RETURN 'done';
    END
    $body$
  $f$, current_schema());
END
$$;

REVOKE ALL ON FUNCTION relay_update_org(text, text, text, text, boolean) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION relay_update_org(text, text, text, text, boolean) TO relay_api;
