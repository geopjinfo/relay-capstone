-- Up Migration
-- REQ-732 part one (D-2205). Invites into an org: an email, an org role (admin or member, never
-- owner) and roles in some of the org's workspaces. The link's token lives in account_tokens
-- (purpose 'invite', subject = the invite id), so this table holds no secret. Only an owner's
-- function writes or reads it: the api role has no grant, and a revoked, replaced or accepted
-- row is kept so the token alone can never bring an invite back.
SET lock_timeout = '5s';

CREATE TABLE org_invites (
  id           text PRIMARY KEY CHECK (id ~ '^inv_[A-Za-z0-9]{1,60}$'),
  org_id       text NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  email        text NOT NULL CHECK (email = lower(email) AND char_length(email) BETWEEN 3 AND 254),
  org_role     text NOT NULL CHECK (org_role IN ('admin', 'member')),
  -- [{workspace_id, role}], each workspace once and in the org; checked by the writing function.
  workspaces   jsonb NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(workspaces) = 'array'),
  invited_by   text REFERENCES users (id) ON DELETE SET NULL,
  created_at   timestamptz NOT NULL DEFAULT now(),
  expires_at   timestamptz NOT NULL,
  -- At most one of these is set; a pending invite has neither.
  accepted_at  timestamptz,
  accepted_by  text REFERENCES users (id) ON DELETE SET NULL,
  revoked_at   timestamptz,
  CHECK (accepted_at IS NULL OR revoked_at IS NULL),
  CHECK (expires_at > created_at)
);
-- One open invite per address per org: inviting again replaces the earlier one.
CREATE UNIQUE INDEX org_invites_open_key ON org_invites (org_id, email)
  WHERE accepted_at IS NULL AND revoked_at IS NULL;
CREATE INDEX org_invites_org_created_idx ON org_invites (org_id, created_at);
-- Account deletion sets these to NULL; without an index each deletion scans the table.
CREATE INDEX org_invites_invited_by_idx ON org_invites (invited_by) WHERE invited_by IS NOT NULL;
CREATE INDEX org_invites_accepted_by_idx ON org_invites (accepted_by) WHERE accepted_by IS NOT NULL;

REVOKE ALL ON org_invites FROM PUBLIC;
ALTER TABLE org_invites ENABLE ROW LEVEL SECURITY;
-- The api role has no grant; the policy keeps the REQ-703 org rule should one ever be added.
CREATE POLICY org_invites_api_org ON org_invites AS RESTRICTIVE TO relay_api
  USING (org_id IN (SELECT workspaces.org_id FROM workspaces
                    WHERE workspaces.id = current_setting('relay.workspace_id', true)))
  WITH CHECK (org_id IN (SELECT workspaces.org_id FROM workspaces
                         WHERE workspaces.id = current_setting('relay.workspace_id', true)));

DO $$
BEGIN
  -- Creates an invite for p_email, revoking an open one to the same address in the org. Answers
  -- 'done', 'denied' (the caller is no owner or admin), 'member' (the address already belongs to
  -- someone in the org), 'invalid_workspace' (a workspace outside the org, archived, or twice) or
  -- 'too_many' (the org has 200 open invites, or made 100 in the last hour).
  EXECUTE format($f$
    CREATE FUNCTION relay_create_org_invite(
      p_user text, p_org_id text, p_id text, p_email text, p_org_role text, p_workspaces jsonb,
      p_expires_at timestamptz
    ) RETURNS text
      LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, %I, pg_temp
    AS $body$
    DECLARE
      v_email text := lower(btrim(p_email));
      v_role text;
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
      RETURN 'done';
    END
    $body$
  $f$, current_schema());

  -- The org's open, unexpired invites for its owners and admins; no rows for anyone else. The
  -- inviter shows by display name, or "a member", never by email.
  EXECUTE format($f$
    CREATE FUNCTION relay_org_invites(p_user text, p_org_id text)
      RETURNS TABLE (
        id text, email text, org_role text, workspaces jsonb, invited_by text,
        created_at timestamptz, expires_at timestamptz
      )
      LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, %I, pg_temp
    AS $body$
      SELECT i.id, i.email, i.org_role, i.workspaces,
             COALESCE(NULLIF(btrim(u.display_name), ''), 'a member'),
             i.created_at, i.expires_at
        FROM org_invites i
        LEFT JOIN users u ON u.id = i.invited_by
       WHERE i.org_id = p_org_id AND i.accepted_at IS NULL AND i.revoked_at IS NULL
         AND i.expires_at > now()
         AND EXISTS (
           SELECT 1 FROM org_memberships me
            WHERE me.user_id = p_user AND me.org_id = p_org_id AND me.role IN ('owner', 'admin'))
       ORDER BY i.created_at DESC, i.id
    $body$
  $f$, current_schema());

  -- Revokes an open, unexpired invite. Answers 'done', 'denied' or 'not_found' (no open invite by
  -- that id in the org).
  EXECUTE format($f$
    CREATE FUNCTION relay_revoke_org_invite(p_user text, p_org_id text, p_id text) RETURNS text
      LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, %I, pg_temp
    AS $body$
    DECLARE
      v_role text;
    BEGIN
      PERFORM pg_advisory_xact_lock(hashtextextended('relay.org_invites:' || p_org_id, 0));
      v_role := relay_org_role_locked(p_user, p_org_id);
      IF v_role IS NULL OR v_role NOT IN ('owner', 'admin') THEN
        RETURN 'denied';
      END IF;
      UPDATE org_invites SET revoked_at = now()
       WHERE id = p_id AND org_id = p_org_id AND accepted_at IS NULL AND revoked_at IS NULL
         AND expires_at > now();
      RETURN CASE WHEN FOUND THEN 'done' ELSE 'not_found' END;
    END
    $body$
  $f$, current_schema());
END
$$;

REVOKE ALL ON FUNCTION relay_create_org_invite(text, text, text, text, text, jsonb, timestamptz) FROM PUBLIC;
REVOKE ALL ON FUNCTION relay_org_invites(text, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION relay_revoke_org_invite(text, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION relay_create_org_invite(text, text, text, text, text, jsonb, timestamptz) TO relay_api;
GRANT EXECUTE ON FUNCTION relay_org_invites(text, text) TO relay_api;
GRANT EXECUTE ON FUNCTION relay_revoke_org_invite(text, text, text) TO relay_api;

