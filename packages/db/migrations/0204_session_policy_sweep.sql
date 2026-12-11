-- Up Migration
-- REQ-436 (D-2666, #373, #376). An org-level session policy change ends expired sessions of the
-- members of every workspace in the org. The api role's row policies show it only the workspace
-- it serves, so the org-wide member read is an owner's function. The org comes from the
-- transaction's relay.workspace_id and must match the argument: a definer function skips the
-- row policies that would otherwise hold the caller to it. Sessions belong to users and have no
-- row policy, so the delete itself needs nothing the api lacks.
--
-- Plan: workspaces_org_idx finds the org's workspaces, the workspace_memberships primary key
-- (workspace_id, user_id) their members, and sessions_user_idx each member's sessions. No row
-- lock beyond the deleted sessions is taken; the caller already holds the per-org session policy
-- advisory lock, so this adds no ordering cycle.
SET lock_timeout = '5s';

DO $$
BEGIN
  EXECUTE format($f$
    CREATE FUNCTION relay_expire_org_sessions(
      p_org_id text, p_idle_seconds integer, p_absolute_seconds integer
    ) RETURNS integer
      LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, %I, pg_temp
    AS $body$
    DECLARE
      v_ws text := nullif(current_setting('relay.workspace_id', true), '');
      v_deleted integer;
    BEGIN
      IF v_ws IS NULL OR NOT EXISTS (
        SELECT 1 FROM workspaces WHERE id = v_ws AND org_id = p_org_id)
      THEN
        RAISE EXCEPTION 'relay_expire_org_sessions needs relay.workspace_id set to a workspace of the org'
          USING ERRCODE = 'insufficient_privilege';
      END IF;
      -- A limit of zero or less would end every member's session, so it is a caller's bug.
      IF p_idle_seconds IS NULL OR p_idle_seconds <= 0
         OR p_absolute_seconds IS NULL OR p_absolute_seconds <= 0
      THEN
        RAISE EXCEPTION 'session limits must be positive' USING ERRCODE = '22023';
      END IF;
      DELETE FROM sessions s
       WHERE s.user_id IN (
               SELECT m.user_id FROM workspace_memberships m
                 JOIN workspaces w ON w.id = m.workspace_id
                WHERE w.org_id = p_org_id)
         AND (s.last_seen_at <= statement_timestamp() - make_interval(secs => p_idle_seconds)
              OR s.created_at <= statement_timestamp() - make_interval(secs => p_absolute_seconds));
      GET DIAGNOSTICS v_deleted = ROW_COUNT;
      RETURN v_deleted;
    END
    $body$
  $f$, current_schema());
END
$$;
REVOKE ALL ON FUNCTION relay_expire_org_sessions(text, integer, integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION relay_expire_org_sessions(text, integer, integer) TO relay_api;
