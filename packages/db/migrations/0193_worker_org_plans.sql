-- Up Migration
-- REQ-744 (D-2024). In multi mode the fair claim holds each org to its plan's running_jobs live
-- leases, an implicit org-wide concurrency key. The worker gets the cap only, through this
-- definer function, as it gets suspensions (0184): no grant on org_plans, so the plans and
-- their other limits stay out of the worker's reach (REQ-750).
SET lock_timeout = '5s';

DO $$
BEGIN
  -- The override wins key by key (REQ-780). Plan limits allow up to 2^53 - 1, so the cap is
  -- numeric, and anything but a JSON number (no row, null, a string) is no cap: null.
  -- Only the claim, which runs across workspaces ('*'), may ask: a scoped call is refused, so a
  -- claim path that forgot the scope fails loudly instead of running every org uncapped.
  EXECUTE format($f$
    CREATE FUNCTION relay_org_running_cap(p_org text)
      RETURNS numeric
      LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, %I, pg_temp
    AS $body$
    DECLARE
      v jsonb;
    BEGIN
      IF current_setting('relay.workspace_id', true) IS DISTINCT FROM '*' THEN
        RAISE EXCEPTION 'relay_org_running_cap runs only across workspaces'
          USING ERRCODE = '42501';
      END IF;
      SELECT (p.limits || coalesce(p.limits_override, '{}'::jsonb)) -> 'running_jobs'
        INTO v FROM org_plans p WHERE p.org_id = p_org;
      RETURN CASE WHEN jsonb_typeof(v) = 'number' THEN (v #>> '{}')::numeric END;
    END
    $body$
  $f$, current_schema());
END
$$;
REVOKE ALL ON FUNCTION relay_org_running_cap(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION relay_org_running_cap(text) TO relay_worker;
