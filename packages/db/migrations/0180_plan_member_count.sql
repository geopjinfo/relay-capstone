-- Up Migration
-- REQ-752 part two, D-2185 (where the gates sit) and D-2234 (what members counts). An org's
-- members are the people the org members page lists: those with an org role and those reached
-- only through a workspace role (0153's relay_org_members).
-- 0162 counted org roles alone, so someone who joined by a workspace invite never counted. Each
-- person counts once however many workspaces they are in. relay_plan_member_counted says whether
-- one user already counts, so a join that adds nobody (a member taking a second workspace) is
-- never held to the limit. Both read only the org of relay.workspace_id.
-- relay_org_anchor_workspace gives an org admin one workspace id of the org for a workspace
-- create to act in (org routes carry no workspace), without relay_org_workspaces' run counts.
SET lock_timeout = '5s';

DO $$
BEGIN
  EXECUTE format($f$
    CREATE OR REPLACE FUNCTION relay_plan_usage(p_metric text, p_counters boolean DEFAULT false)
      RETURNS bigint
      LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, %I, pg_temp
    AS $body$
    DECLARE
      v_org text;
      v_month date := date_trunc('month', now() AT TIME ZONE 'UTC')::date;
      v_live date := CASE WHEN p_counters
                       THEN greatest(v_month, (now() AT TIME ZONE 'UTC')::date - 1)
                       ELSE v_month END;
    BEGIN
      SELECT org_id INTO v_org FROM workspaces
       WHERE id = current_setting('relay.workspace_id', true);
      IF v_org IS NULL THEN
        RAISE EXCEPTION 'relay_plan_usage needs relay.workspace_id' USING ERRCODE = '42501';
      END IF;
      IF p_metric = 'runs' THEN
        RETURN (SELECT coalesce(sum(u.value), 0) FROM org_usage_daily u
                 WHERE u.org_id = v_org AND u.meter = 'runs'
                   AND u.day >= v_month AND u.day < v_live)
             + (SELECT count(*) FROM workflows f
                  JOIN workspaces w ON w.id = f.workspace_id
                  JOIN runs r ON r.workflow_id = f.id
                 WHERE w.org_id = v_org
                   AND r.created_at >= v_live::timestamp AT TIME ZONE 'UTC');
      ELSIF p_metric = 'workflows' THEN
        RETURN (SELECT count(*) FROM workflows f JOIN workspaces w ON w.id = f.workspace_id
                 WHERE w.org_id = v_org);
      ELSIF p_metric = 'members' THEN
        RETURN (SELECT count(*) FROM (
                  SELECT user_id FROM org_memberships WHERE org_id = v_org
                  UNION
                  SELECT m.user_id FROM workspace_memberships m
                    JOIN workspaces w ON w.id = m.workspace_id
                   WHERE w.org_id = v_org) people);
      ELSIF p_metric = 'workspaces' THEN
        RETURN (SELECT count(*) FROM workspaces WHERE org_id = v_org);
      END IF;
      RAISE EXCEPTION 'unknown plan metric %%', p_metric USING ERRCODE = '22023';
    END
    $body$
  $f$, current_schema());

  EXECUTE format($f$
    CREATE FUNCTION relay_plan_member_counted(p_user text) RETURNS boolean
      LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, %I, pg_temp
    AS $body$
    DECLARE
      v_org text;
    BEGIN
      SELECT org_id INTO v_org FROM workspaces
       WHERE id = current_setting('relay.workspace_id', true);
      IF v_org IS NULL THEN
        RAISE EXCEPTION 'relay_plan_member_counted needs relay.workspace_id' USING ERRCODE = '42501';
      END IF;
      RETURN EXISTS (SELECT 1 FROM org_memberships WHERE org_id = v_org AND user_id = p_user)
          OR EXISTS (SELECT 1 FROM workspace_memberships m
                       JOIN workspaces w ON w.id = m.workspace_id
                      WHERE w.org_id = v_org AND m.user_id = p_user);
    END
    $body$
  $f$, current_schema());

  -- NULL for anyone but the org's owners and admins, the only people who create workspaces.
  -- Live workspaces first, then by id, so the same org gives the same anchor each time.
  EXECUTE format($f$
    CREATE FUNCTION relay_org_anchor_workspace(p_user text, p_org_id text) RETURNS text
      LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, %I, pg_temp
    AS $body$
      SELECT w.id FROM workspaces w
       WHERE w.org_id = p_org_id
         AND EXISTS (SELECT 1 FROM org_memberships om
                      WHERE om.user_id = p_user AND om.org_id = p_org_id
                        AND om.role IN ('owner', 'admin'))
       ORDER BY w.archived_at IS NOT NULL, w.id
       LIMIT 1
    $body$
  $f$, current_schema());
END
$$;
REVOKE ALL ON FUNCTION relay_plan_member_counted(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION relay_plan_member_counted(text) TO relay_api;
REVOKE ALL ON FUNCTION relay_org_anchor_workspace(text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION relay_org_anchor_workspace(text, text) TO relay_api;
