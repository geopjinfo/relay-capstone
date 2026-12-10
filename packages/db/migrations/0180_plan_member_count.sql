-- Up Migration
-- REQ-752 part two, D-2185. An org's members are the people the org members page lists: those
-- with an org role and those reached only through a workspace role (0153's relay_org_members).
-- 0162 counted org roles alone, so someone who joined by a workspace invite never counted. Each
-- person counts once however many workspaces they are in. relay_plan_member_counted says whether
-- one user already counts, so a join that adds nobody (a member taking a second workspace) is
-- never held to the limit. Both read only the org of relay.workspace_id.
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
END
$$;
REVOKE ALL ON FUNCTION relay_plan_member_counted(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION relay_plan_member_counted(text) TO relay_api;
