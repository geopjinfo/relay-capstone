-- Up Migration
-- REQ-733 part two (D-2404). Removing someone from an org can be undone for 15 minutes, and the
-- remove dialog can say beforehand what happens to the approvals waiting on them.
-- A removal by an owner or admin keeps what it took away in org_member_removals: the org role and
-- when they joined, each workspace role, and the API keys it revoked. The undo puts those back,
-- in the lock order every member change takes (0157, D-2212): the per-org, per-target advisory
-- lock, the org's workspace member locks in id order, the two users rows in id order, their
-- org_memberships rows, the organizations row, then the removal row. Leaving the org yourself
-- keeps nothing, since no one else should bring you back.
SET lock_timeout = '5s';

CREATE TABLE org_member_removals (
  id               text PRIMARY KEY,
  org_id           text NOT NULL REFERENCES organizations (id) ON DELETE CASCADE,
  user_id          text NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  removed_by       text REFERENCES users (id) ON DELETE SET NULL,
  -- Null for someone reached only through a workspace role.
  org_role         text CHECK (org_role IN ('admin', 'member')),
  org_joined_at    timestamptz,
  -- [{"workspace_id": ..., "role": ..., "joined_at": ...}]
  workspace_roles  jsonb NOT NULL CHECK (jsonb_typeof(workspace_roles) = 'array'),
  revoked_key_ids  text[] NOT NULL DEFAULT '{}',
  removed_at       timestamptz NOT NULL DEFAULT now(),
  -- Set when the removal is undone, or when a later removal of the same person (leaving
  -- included) makes it stale, so only the latest removal can ever be put back.
  closed_at        timestamptz,
  CHECK (org_role IS NULL OR org_joined_at IS NOT NULL)
);
CREATE INDEX org_member_removals_target_idx ON org_member_removals (org_id, user_id, removed_at);
CREATE INDEX org_member_removals_user_idx ON org_member_removals (user_id);
CREATE INDEX org_member_removals_removed_by_idx ON org_member_removals (removed_by)
  WHERE removed_by IS NOT NULL;

ALTER TABLE org_member_removals ENABLE ROW LEVEL SECURITY;
-- The api has no grant and goes through the functions below; the org policy is what the RLS lint
-- asks of an org_id table, so a later grant can't skip org scoping.
CREATE POLICY org_member_removals_api_org ON org_member_removals AS RESTRICTIVE TO relay_api
  USING (org_id IN (SELECT workspaces.org_id FROM workspaces
                    WHERE workspaces.id = current_setting('relay.workspace_id', true)))
  WITH CHECK (org_id IN (SELECT workspaces.org_id FROM workspaces
                         WHERE workspaces.id = current_setting('relay.workspace_id', true)));

DO $$
BEGIN
  -- As 0157's, and a removal by someone else keeps what it took away for the undo.
  EXECUTE format($f$
    CREATE OR REPLACE FUNCTION relay_remove_org_member(p_user text, p_org_id text, p_target text)
      RETURNS text
      LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, %I, pg_temp
    AS $body$
    DECLARE
      v_caller text;
      v_target text;
      v_org_role text;
      v_joined timestamptz;
      v_ws text;
      v_roles jsonb;
      v_keys text[];
    BEGIN
      PERFORM pg_advisory_xact_lock(hashtextextended('relay.org_member:' || p_org_id || ':' || p_target, 0));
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
      v_org_role := v_target;
      IF v_target IS NULL AND EXISTS (
        SELECT 1 FROM workspace_memberships m JOIN workspaces w ON w.id = m.workspace_id
         WHERE w.org_id = p_org_id AND m.user_id = p_target)
      THEN
        v_target := 'member';
      END IF;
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
      SELECT created_at INTO v_joined FROM org_memberships
       WHERE org_id = p_org_id AND user_id = p_target;
      SELECT coalesce(jsonb_agg(jsonb_build_object('workspace_id', m.workspace_id,
                                                   'role', m.role,
                                                   'joined_at', m.created_at)
                                ORDER BY m.workspace_id), '[]'::jsonb)
        INTO v_roles
        FROM workspace_memberships m JOIN workspaces w ON w.id = m.workspace_id
       WHERE w.org_id = p_org_id AND m.user_id = p_target;
      DELETE FROM workspace_memberships m
       USING workspaces w
       WHERE w.id = m.workspace_id AND w.org_id = p_org_id AND m.user_id = p_target;
      WITH revoked AS (
        UPDATE api_keys k SET revoked_at = now()
          FROM workspaces w
         WHERE w.id = k.workspace_id AND w.org_id = p_org_id
           AND k.created_by_user_id = p_target AND k.revoked_at IS NULL
        RETURNING k.id)
      SELECT coalesce(array_agg(id ORDER BY id), '{}') INTO v_keys FROM revoked;
      UPDATE users u SET last_workspace_id = NULL
        FROM workspaces w
       WHERE u.id = p_target AND w.id = u.last_workspace_id AND w.org_id = p_org_id;
      DELETE FROM org_memberships WHERE org_id = p_org_id AND user_id = p_target;
      UPDATE org_member_removals SET closed_at = now()
       WHERE org_id = p_org_id AND user_id = p_target AND closed_at IS NULL;
      IF p_target <> p_user THEN
        INSERT INTO org_member_removals (id, org_id, user_id, removed_by, org_role, org_joined_at,
                                         workspace_roles, revoked_key_ids)
        VALUES ('rmv_' || replace(gen_random_uuid()::text, '-', ''), p_org_id, p_target, p_user,
                v_org_role, v_joined, v_roles, v_keys);
      END IF;
      RETURN 'done';
    END
    $body$
  $f$, current_schema());

  -- Puts back the latest removal of p_target from the org made in the last 15 minutes, for an
  -- owner or admin: 'done', 'denied', 'not_found' (none to undo) or 'already_member' (they are
  -- back in some other way). Workspaces the org no longer has are skipped; keys come back only
  -- in the org's workspaces and only if they are still revoked as of the removal.
  EXECUTE format($f$
    CREATE FUNCTION relay_undo_org_member_removal(p_user text, p_org_id text, p_target text)
      RETURNS text
      LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, %I, pg_temp
    AS $body$
    DECLARE
      v_caller text;
      v_ws text;
      v_removal org_member_removals%%ROWTYPE;
      v_restored integer;
    BEGIN
      PERFORM pg_advisory_xact_lock(hashtextextended('relay.org_member:' || p_org_id || ':' || p_target, 0));
      FOR v_ws IN SELECT id FROM workspaces WHERE org_id = p_org_id ORDER BY id LOOP
        PERFORM pg_advisory_xact_lock(hashtextextended('relay.members:' || v_ws, 0));
      END LOOP;
      PERFORM 1 FROM users WHERE id IN (p_user, p_target) ORDER BY id FOR NO KEY UPDATE;
      SELECT max(role) FILTER (WHERE user_id = p_user)
        INTO v_caller
        FROM (SELECT user_id, role FROM org_memberships
               WHERE org_id = p_org_id AND user_id IN (p_user, p_target)
               ORDER BY user_id FOR UPDATE) locked;
      PERFORM 1 FROM organizations WHERE id = p_org_id FOR NO KEY UPDATE;
      IF v_caller IS NULL OR v_caller NOT IN ('owner', 'admin') OR p_target = p_user THEN
        RETURN 'denied';
      END IF;
      SELECT * INTO v_removal FROM org_member_removals
       WHERE org_id = p_org_id AND user_id = p_target AND closed_at IS NULL
         -- The contract's MEMBER_REMOVAL_UNDO_SECONDS, which the dialog shows.
         AND removed_at > now() - interval '15 minutes'
       ORDER BY removed_at DESC
       LIMIT 1
       FOR UPDATE;
      IF NOT FOUND THEN
        RETURN 'not_found';
      END IF;
      IF EXISTS (SELECT 1 FROM org_memberships WHERE org_id = p_org_id AND user_id = p_target)
         OR EXISTS (SELECT 1 FROM workspace_memberships m JOIN workspaces w ON w.id = m.workspace_id
                     WHERE w.org_id = p_org_id AND m.user_id = p_target)
      THEN
        RETURN 'already_member';
      END IF;
      IF v_removal.org_role IS NOT NULL THEN
        INSERT INTO org_memberships (user_id, org_id, role, created_at)
        VALUES (p_target, p_org_id, v_removal.org_role, v_removal.org_joined_at);
      END IF;
      INSERT INTO workspace_memberships (workspace_id, user_id, role, created_at)
      SELECT r.workspace_id, p_target, r.role, r.joined_at
        FROM jsonb_to_recordset(v_removal.workspace_roles)
               AS r(workspace_id text, role text, joined_at timestamptz)
        JOIN workspaces w ON w.id = r.workspace_id AND w.org_id = p_org_id;
      GET DIAGNOSTICS v_restored = ROW_COUNT;
      -- Nothing left to put them back into: leave the removal as it was and say so.
      IF v_removal.org_role IS NULL AND v_restored = 0 THEN
        RETURN 'not_found';
      END IF;
      UPDATE api_keys k SET revoked_at = NULL
        FROM workspaces w
       WHERE w.id = k.workspace_id AND w.org_id = p_org_id
         AND k.id = ANY (v_removal.revoked_key_ids)
         AND k.revoked_at = v_removal.removed_at;
      UPDATE org_member_removals SET closed_at = now() WHERE id = v_removal.id;
      RETURN 'done';
    END
    $body$
  $f$, current_schema());

  -- What removing p_target would do, for the org's owners and admins (and p_target asking about
  -- leaving): one row, or none for anyone else. `blocked` is why the removal would be refused, if it would.
  -- Approvals count only gates still waiting in the org's workspaces whose pinned policy (the
  -- newest version no later than the run, as the decision path picks it) names p_target as an
  -- approver, a backup, or the assignee the run's input names. `stalled` are those the others the
  -- policy names who stay in the workspace can no longer bring to the count, with the votes
  -- already cast. Votes p_target already cast stay counted.
  EXECUTE format($f$
    CREATE FUNCTION relay_org_member_removal_impact(p_user text, p_org_id text, p_target text)
      RETURNS TABLE (allowed boolean, blocked text, api_keys integer, approvals_named integer,
                     approvals_stalled integer, approvals_voted integer)
      LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, %I, pg_temp
    AS $body$
      WITH ws AS (SELECT id FROM workspaces WHERE org_id = p_org_id),
      target AS (
        SELECT coalesce(
                 (SELECT role FROM org_memberships WHERE org_id = p_org_id AND user_id = p_target),
                 (SELECT 'member' FROM workspace_memberships
                   WHERE user_id = p_target AND workspace_id IN (SELECT id FROM ws) LIMIT 1))
                 AS role),
      gates AS (
        SELECT a.id, a.workspace_id, pin.required_approvals AS required,
               (p_target = ANY (people.ids)) AS named,
               EXISTS (SELECT 1 FROM approval_votes v
                        WHERE v.approval_id = a.id AND v.user_id = p_target) AS voted,
               (SELECT count(*) FROM approval_votes v
                 WHERE v.approval_id = a.id AND v.user_id <> p_target) AS others_voted,
               (SELECT count(DISTINCT u) FROM unnest(people.ids) u
                 WHERE u <> p_target
                   AND EXISTS (SELECT 1 FROM workspace_memberships m
                                WHERE m.workspace_id = a.workspace_id AND m.user_id = u)
                   AND NOT EXISTS (SELECT 1 FROM approval_votes v
                                    WHERE v.approval_id = a.id AND v.user_id = u)) AS others_left
          FROM approvals a
          JOIN runs r ON r.id = a.run_id
          CROSS JOIN LATERAL (
            SELECT p.required_approvals, p.approver_user_ids, p.escalation_user_ids,
                   p.assignee_input_path
              FROM approval_policies p
             WHERE p.workspace_id = a.workspace_id
               AND p.workflow_id = r.workflow_id
               AND p.node_id = a.node_id
               AND p.created_at <= r.created_at
             ORDER BY p.version DESC
             LIMIT 1) pin
          -- The assignee the run's input names counts as the decision path reads it (0088).
          CROSS JOIN LATERAL (
            SELECT pin.approver_user_ids || pin.escalation_user_ids
                   || coalesce((SELECT array_agg(u.id) FROM users u
                                 JOIN workspace_memberships m
                                   ON m.user_id = u.id AND m.workspace_id = a.workspace_id
                                WHERE pin.assignee_input_path IS NOT NULL
                                  AND u.disabled_at IS NULL
                                  AND jsonb_typeof(r.input #> string_to_array(pin.assignee_input_path, '.')) = 'string'
                                  AND lower(u.email) = lower(r.input #>> string_to_array(pin.assignee_input_path, '.'))),
                               '{}') AS ids) people
         WHERE a.workspace_id IN (SELECT id FROM ws) AND a.status = 'pending')
      SELECT
        true,
        CASE
          WHEN target.role IS NULL THEN 'not_member'
          WHEN target.role = 'owner' THEN 'protected'
          WHEN EXISTS (
            SELECT 1 FROM workspace_memberships m
             WHERE m.workspace_id IN (SELECT id FROM ws) AND m.user_id = p_target
               AND m.role = 'owner'
               AND NOT EXISTS (SELECT 1 FROM workspace_memberships o
                                WHERE o.workspace_id = m.workspace_id AND o.role = 'owner'
                                  AND o.user_id <> p_target))
            THEN 'last_owner'
        END,
        (SELECT count(*)::integer FROM api_keys k
          WHERE k.workspace_id IN (SELECT id FROM ws)
            AND k.created_by_user_id = p_target AND k.revoked_at IS NULL
            AND (k.expires_at IS NULL OR k.expires_at > now())),
        (SELECT count(*)::integer FROM gates WHERE named AND NOT voted),
        (SELECT count(*)::integer FROM gates
          WHERE named AND NOT voted AND others_left + others_voted < required),
        (SELECT count(*)::integer FROM gates WHERE voted)
      FROM target
      LEFT JOIN LATERAL (SELECT role FROM org_memberships
                          WHERE org_id = p_org_id AND user_id = p_user) caller ON true
      -- Nothing at all for anyone else: no row is read as denied, and no count is worked out.
      WHERE caller.role IN ('owner', 'admin') OR (p_user = p_target AND target.role IS NOT NULL)
    $body$
  $f$, current_schema());
END
$$;
REVOKE ALL ON FUNCTION relay_undo_org_member_removal(text, text, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION relay_org_member_removal_impact(text, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION relay_undo_org_member_removal(text, text, text) TO relay_api;
GRANT EXECUTE ON FUNCTION relay_org_member_removal_impact(text, text, text) TO relay_api;
