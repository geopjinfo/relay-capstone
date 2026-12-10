-- Up Migration
-- Deleting one's own account (REQ-726, D-2138). The api role can't delete users; this owner's
-- function does, and only while every org and workspace the person owns has another owner.
-- Lock order: the workspace membership locks every writer of workspace_memberships takes (0043),
-- in id order and before any row lock, as that trigger requires; then the user row; then the
-- orgs they own, in id order, so an owner leaving the same org at the same moment waits here.
-- Memberships and owned orgs are read again after the user lock: one gained in between is
-- locked without waiting, or answers 'busy'.
-- Keys the person made are revoked and kept without their maker; sessions, links, memberships
-- and credentials go with the row by their cascades.
SET lock_timeout = '5s';

DO $$
BEGIN
  EXECUTE format($f$
    CREATE FUNCTION relay_delete_account(p_user_id text)
      RETURNS text
      LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, %I, pg_temp
    AS $body$
    DECLARE
      v_orgs text[];
      v_workspaces text[];
      v_late text;
    BEGIN
      SELECT coalesce(array_agg(DISTINCT workspace_id ORDER BY workspace_id), '{}')
        INTO v_workspaces FROM workspace_memberships WHERE user_id = p_user_id;
      PERFORM pg_advisory_xact_lock(hashtextextended('relay.members:' || w, 0))
         FROM unnest(v_workspaces) AS w ORDER BY w;
      PERFORM 1 FROM users WHERE id = p_user_id AND disabled_at IS NULL FOR UPDATE;
      IF NOT FOUND THEN
        RETURN 'not_found';
      END IF;
      -- A membership added before the user lock is held is locked now without waiting: a writer
      -- holding it may be waiting on this user row, so waiting here could deadlock.
      FOR v_late IN
        SELECT DISTINCT workspace_id FROM workspace_memberships
         WHERE user_id = p_user_id AND NOT (workspace_id = ANY (v_workspaces))
      LOOP
        IF NOT pg_try_advisory_xact_lock(hashtextextended('relay.members:' || v_late, 0)) THEN
          RETURN 'busy';
        END IF;
      END LOOP;
      SELECT coalesce(array_agg(org_id ORDER BY org_id), '{}') INTO v_orgs
        FROM org_memberships WHERE user_id = p_user_id AND role = 'owner';
      PERFORM 1 FROM organizations WHERE id = ANY (v_orgs) ORDER BY id FOR NO KEY UPDATE;
      IF EXISTS (
        SELECT 1 FROM org_memberships
         WHERE user_id = p_user_id AND role = 'owner' AND NOT (org_id = ANY (v_orgs))
      ) THEN
        RETURN 'busy';
      END IF;
      IF EXISTS (SELECT 1 FROM relay_user_sole_owner_orgs(p_user_id)) THEN
        RETURN 'sole_owner';
      END IF;
      -- The keep-owner trigger would refuse the cascade; this says why instead of failing.
      IF EXISTS (
        SELECT 1 FROM workspace_memberships m
         WHERE m.user_id = p_user_id AND m.role = 'owner'
           AND NOT EXISTS (
             SELECT 1 FROM workspace_memberships o
              WHERE o.workspace_id = m.workspace_id AND o.role = 'owner'
                AND o.user_id <> p_user_id
           )
      ) THEN
        RETURN 'sole_owner';
      END IF;
      UPDATE api_keys
         SET revoked_at = coalesce(revoked_at, now()), created_by_user_id = NULL
       WHERE created_by_user_id = p_user_id;
      DELETE FROM account_tokens
       WHERE subject = p_user_id AND purpose IN ('verify_email', 'reset_password');
      DELETE FROM users WHERE id = p_user_id;
      RETURN 'deleted';
    END
    $body$
  $f$, current_schema());
END
$$;
REVOKE ALL ON FUNCTION relay_delete_account(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION relay_delete_account(text) TO relay_api;
