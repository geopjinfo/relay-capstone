-- Up Migration
-- The operator's model key in multi mode (REQ-754, D-2186). A tenant run calls the model on the
-- operator's key only when the org's plan sets `operator_ai_key: true`; each call it makes is
-- booked with `operator_key` so the spend is metered per org apart from the org's own keys.
-- The worker still can't read plans (REQ-750): it asks one owner's function for the one answer.
SET lock_timeout = '5s';

-- A constant default adds the column without a rewrite; earlier rows read false, as no plan could
-- grant the key before this.
ALTER TABLE ai_cost_ledger ADD COLUMN operator_key boolean NOT NULL DEFAULT false;

-- The counters table is a few rows per org and day, so the new check is validated in place.
ALTER TABLE org_usage_daily DROP CONSTRAINT org_usage_daily_meter_check;
ALTER TABLE org_usage_daily ADD CONSTRAINT org_usage_daily_meter_check
  CHECK (meter IN ('runs', 'steps', 'ai_spend_micros', 'ai_operator_spend_micros'));

DO $$
BEGIN
  -- Whether the workspace's org plan grants the operator key. Only a JSON true does: no plan, a
  -- missing key or any other value is no, so a bad stored value never spends the operator's money.
  EXECUTE format($f$
    CREATE FUNCTION relay_org_operator_ai_key(p_workspace_id text) RETURNS boolean
      LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, %I, pg_temp
    AS $body$
      SELECT coalesce((
        SELECT p.limits -> 'operator_ai_key' = 'true'::jsonb
          FROM workspaces w JOIN org_plans p ON p.org_id = w.org_id
         WHERE w.id = p_workspace_id
      ), false)
    $body$
  $f$, current_schema());

  -- 0137's count with the operator-key spend as its own meter. It is a part of ai_spend_micros,
  -- not added to it; an org with none gets no row, so the other meters' counts are unchanged.
  EXECUTE format($f$
    CREATE OR REPLACE FUNCTION relay_usage_count(p_day date)
      RETURNS TABLE (org_id text, meter text, value bigint)
      LANGUAGE sql STABLE SET search_path = pg_catalog, %I, pg_temp
    AS $body$
      WITH b AS (
        SELECT p_day::timestamp AT TIME ZONE 'UTC' AS lo,
               (p_day + 1)::timestamp AT TIME ZONE 'UTC' AS hi
      )
      SELECT w.org_id, 'runs'::text, count(*)::bigint
        FROM runs r JOIN workspaces w ON w.id = r.workspace_id, b
       WHERE r.created_at >= b.lo AND r.created_at < b.hi
       GROUP BY w.org_id
      UNION ALL
      SELECT w.org_id, 'steps', count(*)::bigint
        FROM steps s JOIN workspaces w ON w.id = s.workspace_id, b
       WHERE s.started_at >= b.lo AND s.started_at < b.hi
         -- A recovered run's copied prefix keeps the source's start time; it ran once (0044).
         AND s.carried_from_run_id IS NULL
       GROUP BY w.org_id
      UNION ALL
      -- Unpriced calls count as zero here; the ledger keeps their tokens for a later price.
      SELECT w.org_id, 'ai_spend_micros', coalesce(sum(l.cost_micros), 0)::bigint
        FROM ai_cost_ledger l JOIN workspaces w ON w.id = l.workspace_id, b
       WHERE l.created_at >= b.lo AND l.created_at < b.hi
       GROUP BY w.org_id
      UNION ALL
      SELECT w.org_id, 'ai_operator_spend_micros', coalesce(sum(l.cost_micros), 0)::bigint
        FROM ai_cost_ledger l JOIN workspaces w ON w.id = l.workspace_id, b
       WHERE l.created_at >= b.lo AND l.created_at < b.hi AND l.operator_key
       GROUP BY w.org_id
    $body$
  $f$, current_schema());
END
$$;
REVOKE ALL ON FUNCTION relay_org_operator_ai_key(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION relay_org_operator_ai_key(text) TO relay_worker;
