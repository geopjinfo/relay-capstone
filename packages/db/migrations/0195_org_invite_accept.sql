-- Up Migration
-- REQ-732 part two (D-2207). What an invite link shows before anyone signs in, and taking it up.
-- Both are owner's functions: org_invites has no api grant (0194), and joining writes rows in
-- every workspace the invite names, which the api role's row policies don't allow.
SET lock_timeout = '5s';

DO $$
BEGIN
  -- An open, unexpired invite as its link shows it: the org, the inviter by display name (never
  -- by email), the roles and the org's workspace for the accept's plan check. No row once the
  -- invite was accepted, revoked, replaced or has expired, or the org has no active workspace.
  -- Only the org's active workspaces are listed.
  EXECUTE format($f$
    CREATE FUNCTION relay_invite_preview(p_id text)
      RETURNS TABLE (
        org_id text, org_name text, invited_by text, email text, org_role text,
        workspaces jsonb, expires_at timestamptz, anchor_workspace_id text
      )
      LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, %I, pg_temp
    AS $body$
      SELECT o.id, o.name, COALESCE(NULLIF(btrim(u.display_name), ''), 'a member'),
             i.email, i.org_role,
             COALESCE((
               SELECT jsonb_agg(jsonb_build_object('name', w.name, 'role', e->>'role')
                                ORDER BY w.name, w.id)
                 FROM jsonb_array_elements(i.workspaces) e
                 JOIN workspaces w ON w.id = e->>'workspace_id' AND w.org_id = i.org_id
                                  AND w.archived_at IS NULL), '[]'::jsonb),
             i.expires_at,
             (SELECT w.id FROM workspaces w
               WHERE w.org_id = o.id AND w.archived_at IS NULL
               ORDER BY w.created_at, w.id LIMIT 1)
        FROM org_invites i
        JOIN organizations o ON o.id = i.org_id
        LEFT JOIN users u ON u.id = i.invited_by
       WHERE i.id = p_id AND i.accepted_at IS NULL AND i.revoked_at IS NULL
         AND i.expires_at > now()
         -- With every workspace archived there is nothing to join through: the link is dead.
         AND EXISTS (SELECT 1 FROM workspaces w WHERE w.org_id = o.id AND w.archived_at IS NULL)
    $body$
  $f$, current_schema());

  -- Takes up an open invite for p_user: the org role, and each named workspace that is still
  -- active. Answers 'done', 'gone' (not open, or expired), 'unverified' (the user's email isn't
  -- verified), 'email_mismatch' (the invite is for another address) or 'member' (already in the
  -- org). With p_join false it takes the locks, checks, and answers 'ok' without writing, so the
  -- caller can run the plan check between the two calls with the locks still held. The caller
  -- holds the invite's advisory locks (address, then org; org-invite-repository lockFor) and
  -- spends the link in the same transaction: this function trusts it to. It takes the D-2212
  -- order after those locks:
  -- the org's workspace member locks in id order, the user's row, their org row, the org row,
  -- then the invite row.
  EXECUTE format($f$
    CREATE FUNCTION relay_accept_org_invite(p_user text, p_id text, p_join boolean) RETURNS text
      LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, %I, pg_temp
    AS $body$
    DECLARE
      v_org text;
      v_ws text;
      v_email text;
      v_verified timestamptz;
      v_invite org_invites%%ROWTYPE;
      v_first text;
    BEGIN
      -- org_id never changes, so reading it unlocked to pick the locks is safe.
      SELECT org_id INTO v_org FROM org_invites WHERE id = p_id;
      IF v_org IS NULL THEN
        RETURN 'gone';
      END IF;
      FOR v_ws IN SELECT id FROM workspaces WHERE org_id = v_org ORDER BY id LOOP
        PERFORM pg_advisory_xact_lock(hashtextextended('relay.members:' || v_ws, 0));
      END LOOP;
      SELECT email, email_verified_at INTO v_email, v_verified
        FROM users WHERE id = p_user FOR NO KEY UPDATE;
      PERFORM 1 FROM org_memberships WHERE user_id = p_user AND org_id = v_org FOR UPDATE;
      PERFORM 1 FROM organizations WHERE id = v_org FOR NO KEY UPDATE;
      SELECT * INTO v_invite FROM org_invites WHERE id = p_id FOR UPDATE;
      -- Deleted since the unlocked read (its org went): every field below would be null.
      IF NOT FOUND THEN
        RETURN 'gone';
      END IF;
      IF v_invite.accepted_at IS NOT NULL OR v_invite.revoked_at IS NOT NULL
         OR v_invite.expires_at <= now() OR v_email IS NULL
      THEN
        RETURN 'gone';
      END IF;
      IF lower(v_email) <> v_invite.email THEN
        RETURN 'email_mismatch';
      END IF;
      IF v_verified IS NULL THEN
        RETURN 'unverified';
      END IF;
      IF EXISTS (SELECT 1 FROM org_memberships WHERE user_id = p_user AND org_id = v_org)
         OR EXISTS (SELECT 1 FROM workspace_memberships m
                      JOIN workspaces w ON w.id = m.workspace_id
                     WHERE m.user_id = p_user AND w.org_id = v_org)
      THEN
        RETURN 'member';
      END IF;
      IF NOT p_join THEN
        RETURN 'ok';
      END IF;
      INSERT INTO org_memberships (user_id, org_id, role) VALUES (p_user, v_org, v_invite.org_role);
      INSERT INTO workspace_memberships (workspace_id, user_id, role)
      SELECT w.id, p_user, e->>'role'
        FROM jsonb_array_elements(v_invite.workspaces) e
        JOIN workspaces w ON w.id = e->>'workspace_id' AND w.org_id = v_org
                         AND w.archived_at IS NULL
       ORDER BY w.id;
      -- Lands the switcher in the org they just joined, where they have a workspace role.
      SELECT w.id INTO v_first
        FROM jsonb_array_elements(v_invite.workspaces) e
        JOIN workspaces w ON w.id = e->>'workspace_id' AND w.org_id = v_org
                         AND w.archived_at IS NULL
       ORDER BY w.created_at, w.id LIMIT 1;
      IF v_first IS NOT NULL THEN
        UPDATE users SET last_workspace_id = v_first WHERE id = p_user;
      END IF;
      UPDATE org_invites SET accepted_at = now(), accepted_by = p_user WHERE id = p_id;
      RETURN 'done';
    END
    $body$
  $f$, current_schema());
END
$$;

REVOKE ALL ON FUNCTION relay_invite_preview(text) FROM PUBLIC;
REVOKE ALL ON FUNCTION relay_accept_org_invite(text, text, boolean) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION relay_invite_preview(text) TO relay_api;
GRANT EXECUTE ON FUNCTION relay_accept_org_invite(text, text, boolean) TO relay_api;
