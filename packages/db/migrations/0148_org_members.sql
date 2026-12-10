-- Up Migration
-- REQ-733 (D-2144). The org members page lists, changes and removes members across every
-- workspace of an org, which the api role's one-workspace row policies don't allow, so each is
-- an owner's function that checks the caller's org role itself and touches only that org's rows.
--
-- Lock order, the same in every function here: a per-org, per-target advisory lock, then the
-- caller's and the target's org_memberships rows together in user id order, then the workspace
-- member advisory locks in workspace id order
-- (the ones 0043's trigger tries), then workspace_memberships, api_keys and users rows. Taking
-- the advisory locks before any workspace_memberships row lock is what 0043 asks of writers.
--
-- Someone who joined one workspace by a workspace invite has a role there but no org row. They
-- count as a plain org member here, as the switcher already lists them (0143), so the org page
-- shows, changes and removes them too; changing their org role or transferring to them writes
-- the org row they lacked.
SET lock_timeout = '5s';

DO $$
BEGIN
  -- Every org member with their roles in the org's workspaces, for the org's owners and admins
  -- only; no rows for anyone else.
  EXECUTE format($f$
    CREATE FUNCTION relay_org_members(p_user text, p_org_id text)
      RETURNS TABLE (
        user_id text, email text, display_name text, org_role text, joined_at timestamptz,
        totp_enabled boolean, workspaces jsonb
      )
      LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, %I, pg_temp
    AS $body$
      WITH people AS (
        SELECT om.user_id, om.role, om.created_at FROM org_memberships om
         WHERE om.org_id = p_org_id
        UNION ALL
        SELECT m.user_id, 'member', min(m.created_at) FROM workspace_memberships m
          JOIN workspaces w ON w.id = m.workspace_id
         WHERE w.org_id = p_org_id
           AND NOT EXISTS (
             SELECT 1 FROM org_memberships om
              WHERE om.org_id = p_org_id AND om.user_id = m.user_id)
         GROUP BY m.user_id
      )
      SELECT u.id, u.email, u.display_name, p.role, p.created_at,
             EXISTS (
               SELECT 1 FROM user_credentials c
                WHERE c.user_id = u.id
                  AND (c.totp_secret IS NOT NULL OR c.totp_sealed IS NOT NULL)),
             COALESCE((
               SELECT jsonb_agg(
                        jsonb_build_object('workspace_id', m.workspace_id, 'role', m.role)
                        ORDER BY m.workspace_id)
                 FROM workspace_memberships m
                 JOIN workspaces w ON w.id = m.workspace_id
                WHERE w.org_id = p_org_id AND m.user_id = u.id), '[]'::jsonb)
        FROM people p
        JOIN users u ON u.id = p.user_id
       WHERE EXISTS (
           SELECT 1 FROM org_memberships me
            WHERE me.user_id = p_user AND me.org_id = p_org_id AND me.role IN ('owner', 'admin'))
       ORDER BY lower(u.email), u.id
    $body$
  $f$, current_schema());

  -- Changes another member's org role (never to or from owner) and, when p_workspaces is not
  -- NULL, sets their roles in the org's workspaces to exactly that list. Answers 'done',
  -- 'denied' (the caller is no owner or admin), 'not_member', 'protected' (the target is the
  -- owner or the caller), 'invalid_workspace' (a workspace outside the org, or one twice) or
  -- 'last_owner' (the change would leave a workspace with no owner).
  EXECUTE format($f$
    CREATE FUNCTION relay_update_org_member(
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
      SELECT max(role) FILTER (WHERE user_id = p_user), max(role) FILTER (WHERE user_id = p_target)
        INTO v_caller, v_target
        FROM (SELECT user_id, role FROM org_memberships
               WHERE org_id = p_org_id AND user_id IN (p_user, p_target)
               ORDER BY user_id FOR UPDATE) locked;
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
        FOR v_ws IN SELECT id FROM workspaces WHERE org_id = p_org_id ORDER BY id LOOP
          PERFORM pg_advisory_xact_lock(hashtextextended('relay.members:' || v_ws, 0));
        END LOOP;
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
  -- The owner is never removed: they transfer the org first. A workspace the member was the
  -- only owner of passes to the org's owner, so no workspace is left without one. Answers
  -- 'done', 'denied', 'not_member', 'protected' (the target owns the org) or 'last_owner' (a
  -- workspace would have no owner and the org has none to take it).
  EXECUTE format($f$
    CREATE FUNCTION relay_remove_org_member(p_user text, p_org_id text, p_target text)
      RETURNS text
      LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, %I, pg_temp
    AS $body$
    DECLARE
      v_caller text;
      v_target text;
      v_owner text;
      v_ws text;
    BEGIN
      -- First, before any row is read: every change to one person in one org queues here, a
      -- workspace-only member (no org row to lock) included, so the roles read next are current.
      PERFORM pg_advisory_xact_lock(hashtextextended('relay.org_member:' || p_org_id || ':' || p_target, 0));
      SELECT max(role) FILTER (WHERE user_id = p_user), max(role) FILTER (WHERE user_id = p_target)
        INTO v_caller, v_target
        FROM (SELECT user_id, role FROM org_memberships
               WHERE org_id = p_org_id AND user_id IN (p_user, p_target)
               ORDER BY user_id FOR UPDATE) locked;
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
      FOR v_ws IN
        SELECT m.workspace_id FROM workspace_memberships m
          JOIN workspaces w ON w.id = m.workspace_id
         WHERE w.org_id = p_org_id AND m.user_id = p_target
         ORDER BY m.workspace_id
      LOOP
        PERFORM pg_advisory_xact_lock(hashtextextended('relay.members:' || v_ws, 0));
      END LOOP;
      -- Normally one owner; with several (an operator can make more), the first by id. A transfer
      -- running now may still move the role on, which leaves the hand-off with a fellow admin.
      SELECT user_id INTO v_owner FROM org_memberships
       WHERE org_id = p_org_id AND role = 'owner' ORDER BY user_id LIMIT 1;
      IF EXISTS (
        SELECT 1 FROM workspace_memberships m
          JOIN workspaces w ON w.id = m.workspace_id
         WHERE w.org_id = p_org_id AND m.user_id = p_target AND m.role = 'owner'
           AND NOT EXISTS (
             SELECT 1 FROM workspace_memberships o
              WHERE o.workspace_id = m.workspace_id AND o.role = 'owner'
                AND o.user_id <> p_target))
      THEN
        IF v_owner IS NULL THEN
          RETURN 'last_owner';
        END IF;
        INSERT INTO workspace_memberships (workspace_id, user_id, role)
        SELECT m.workspace_id, v_owner, 'owner'
          FROM workspace_memberships m
          JOIN workspaces w ON w.id = m.workspace_id
         WHERE w.org_id = p_org_id AND m.user_id = p_target AND m.role = 'owner'
           AND NOT EXISTS (
             SELECT 1 FROM workspace_memberships o
              WHERE o.workspace_id = m.workspace_id AND o.role = 'owner'
                AND o.user_id <> p_target)
         ORDER BY m.workspace_id
        ON CONFLICT (workspace_id, user_id) DO UPDATE SET role = 'owner', updated_at = now();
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
    CREATE FUNCTION relay_transfer_org(p_user text, p_org_id text, p_target text)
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
      SELECT max(role) FILTER (WHERE user_id = p_user), max(role) FILTER (WHERE user_id = p_target)
        INTO v_caller, v_target
        FROM (SELECT user_id, role FROM org_memberships
               WHERE org_id = p_org_id AND user_id IN (p_user, p_target)
               ORDER BY user_id FOR UPDATE) locked;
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
END
$$;
REVOKE ALL ON FUNCTION relay_org_members(text, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION relay_update_org_member(text, text, text, text, jsonb) FROM PUBLIC;
REVOKE ALL ON FUNCTION relay_remove_org_member(text, text, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION relay_transfer_org(text, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION relay_org_members(text, text) TO relay_api;
GRANT EXECUTE ON FUNCTION relay_update_org_member(text, text, text, text, jsonb) TO relay_api;
GRANT EXECUTE ON FUNCTION relay_remove_org_member(text, text, text) TO relay_api;
GRANT EXECUTE ON FUNCTION relay_transfer_org(text, text, text) TO relay_api;
