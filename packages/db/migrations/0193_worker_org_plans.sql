-- Up Migration
-- REQ-744 (D-2024). In multi mode the fair claim holds each org to its plan's running_jobs live
-- leases, an implicit org-wide concurrency key. The worker gets the caps only, through this
-- definer function, read once per claim statement, as it gets suspensions (0184): no grant on org_plans, so the plans and
-- their other limits stay out of the worker's reach (REQ-750).
SET lock_timeout = '5s';

DO $$
BEGIN
  -- One row per org whose plan names running_jobs; an org without one has no cap. The override
  -- wins key by key (REQ-780). Plan limits allow up to 2^53 - 1, so caps are numeric. A JSON
  -- null is no cap (no row). A value the plan schema would refuse (a string, an object, a
  -- negative or a fraction) is a cap of 0: that org gets no new claims until it is fixed, and
  -- the others are untouched. Raising would stop every org's claims. The CASEs keep the cast to
  -- JSON numbers. Only the claim, which runs across workspaces ('*'), may ask: a scoped call is
  -- refused, so a claim path that forgot the scope fails loudly instead of running uncapped.
  EXECUTE format($f$
    CREATE FUNCTION relay_org_running_caps()
      RETURNS TABLE (org_id text, cap numeric)
      LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, %I, pg_temp
    AS $body$
    BEGIN
      IF current_setting('relay.workspace_id', true) IS DISTINCT FROM '*' THEN
        RAISE EXCEPTION 'relay_org_running_caps runs only across workspaces'
          USING ERRCODE = '42501';
      END IF;
      RETURN QUERY
        SELECT x.org_id,
               CASE WHEN jsonb_typeof(x.v) <> 'number' THEN 0::numeric
                    ELSE CASE WHEN (x.v #>> '{}')::numeric >= 0
                                   AND (x.v #>> '{}')::numeric = trunc((x.v #>> '{}')::numeric)
                              THEN (x.v #>> '{}')::numeric
                              ELSE 0::numeric END
               END
          FROM (SELECT p.org_id,
                       (p.limits || coalesce(p.limits_override, '{}'::jsonb)) -> 'running_jobs' AS v
                  FROM org_plans p) x
         WHERE x.v IS NOT NULL AND jsonb_typeof(x.v) <> 'null';
    END
    $body$
  $f$, current_schema());
END
$$;
REVOKE ALL ON FUNCTION relay_org_running_caps() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION relay_org_running_caps() TO relay_worker;
