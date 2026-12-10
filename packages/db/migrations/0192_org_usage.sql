-- Up Migration
-- REQ-755, D-2320, D-2321. The usage page shows an org's use across all its workspaces, while
-- the api role sees only the workspace its transaction names. This owner's function answers the
-- org of relay.workspace_id, and only to that org's owners and admins, as the members page is.
-- One row per metric with a null workspace_id for the org's total, then one per workspace.
-- Runs, workflows, members and workspaces totals are relay_plan_usage's, so the page shows what
-- the plan gate counts. Steps and AI spend follow the same rule: with p_counters (REQ-751 on)
-- the counters for days before yesterday plus a live count from yesterday on, else a live count
-- of the month. The split by workspace is always a live count of the month's stored rows, since
-- the counters are per org; after retention purges counted rows it can sum below the total.
-- p_ai_meter picks the AI line: ai_operator_spend_micros (multi mode: what the plan's limit
-- caps, D-2261) or ai_spend_micros (single mode: all spend, no limit applies). The live part
-- counts what relay_usage_count stores for the meter, so the split never exceeds the total
-- once the rollup has counted every day before yesterday.
-- The api runs this under a 5 s statement_timeout (D-2321).
-- Storage (D-2321) is the bytes Postgres stores (pg_column_size, after compression) of run
-- inputs, step outputs, workflow samples and knowledge-base chunk text and embeddings. Steps
-- are reached through their runs, by runs' workspace index and steps' (run_id, step_seq) key.
SET lock_timeout = '5s';

DO $$
BEGIN
  EXECUTE format($f$
    CREATE FUNCTION relay_org_usage(p_user text, p_counters boolean, p_ai_meter text)
      RETURNS TABLE (metric text, workspace_id text, used bigint)
      LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, %I, pg_temp
    AS $body$
    #variable_conflict use_column
    DECLARE
      v_org text;
      v_month date := date_trunc('month', now() AT TIME ZONE 'UTC')::date;
      v_counters boolean;
      v_live date;
      v_month_at timestamptz := v_month::timestamp AT TIME ZONE 'UTC';
      v_live_at timestamptz;
      v_operator boolean;
      v_kb jsonb := '{}';
    BEGIN
      IF p_ai_meter IS NULL OR p_ai_meter NOT IN ('ai_spend_micros', 'ai_operator_spend_micros') THEN
        RAISE EXCEPTION 'unknown AI meter %%', p_ai_meter USING ERRCODE = '22023';
      END IF;
      v_operator := p_ai_meter = 'ai_operator_spend_micros';
      SELECT w.org_id INTO v_org FROM workspaces w
       WHERE w.id = current_setting('relay.workspace_id', true);
      IF v_org IS NULL THEN
        RAISE EXCEPTION 'relay_org_usage needs relay.workspace_id' USING ERRCODE = '42501';
      END IF;
      IF NOT EXISTS (SELECT 1 FROM org_memberships om
                      WHERE om.org_id = v_org AND om.user_id = p_user
                        AND om.role IN ('owner', 'admin')) THEN
        RAISE EXCEPTION 'only the org''s owners and admins read its usage' USING ERRCODE = '42501';
      END IF;
      -- Counters stand in for closed days only once the rollup has counted this org this month;
      -- before that every number is a live count, as counted_at null says (REQ-755).
      v_counters := p_counters AND EXISTS (SELECT 1 FROM org_usage_daily u
                                            WHERE u.org_id = v_org AND u.day >= v_month);
      v_live := CASE WHEN v_counters
                  THEN greatest(v_month, (now() AT TIME ZONE 'UTC')::date - 1)
                  ELSE v_month END;
      v_live_at := v_live::timestamp AT TIME ZONE 'UTC';
      -- Knowledge bases exist only on a pgvector server (0105), so their tables may be missing.
      IF to_regclass('kb_chunks') IS NOT NULL THEN
        EXECUTE $kb$
          SELECT coalesce(jsonb_object_agg(k.workspace_id, k.n), '{}')
            FROM (SELECT c.workspace_id,
                         sum(pg_column_size(c.text) + pg_column_size(c.embedding))::bigint AS n
                    FROM kb_chunks c JOIN workspaces w ON w.id = c.workspace_id
                   WHERE w.org_id = $1
                   GROUP BY c.workspace_id) k
        $kb$ INTO v_kb USING v_org;
      END IF;

      RETURN QUERY
      WITH ws AS (
        SELECT w.id FROM workspaces w WHERE w.org_id = v_org
      ), spend AS (
        SELECT l.workspace_id, l.cost_micros, l.created_at
          FROM ai_cost_ledger l
         WHERE l.workspace_id IN (SELECT id FROM ws) AND l.created_at >= v_month_at
           AND (l.operator_key OR NOT v_operator)
        UNION ALL
        -- As relay_usage_count (0180) counts both AI meters: calls outside runs are booked only
        -- on the operator's key, so each meter's counter holds them, and the live part must too.
        SELECT o.workspace_id, o.cost_micros, o.created_at
          FROM ai_operator_usage o
         WHERE o.workspace_id IN (SELECT id FROM ws) AND o.created_at >= v_month_at
      ), live_steps AS (
        SELECT s.workspace_id, s.started_at FROM steps s
         WHERE s.workspace_id IN (SELECT id FROM ws) AND s.started_at >= v_month_at
           AND s.carried_from_run_id IS NULL
      ), counted AS (
        SELECT u.meter, coalesce(sum(u.value), 0)::bigint AS n FROM org_usage_daily u
         WHERE v_counters AND u.org_id = v_org AND u.day >= v_month AND u.day < v_live
         GROUP BY u.meter
      ), split AS (
        SELECT 'runs'::text AS m, w.id AS ws_id,
               (SELECT count(*) FROM runs r
                 WHERE r.workspace_id = w.id AND r.created_at >= v_month_at)::bigint AS n
          FROM ws w
        UNION ALL
        SELECT 'steps', w.id,
               (SELECT count(*) FROM live_steps s WHERE s.workspace_id = w.id)::bigint
          FROM ws w
        UNION ALL
        SELECT 'ai_spend_micros', w.id,
               (SELECT coalesce(sum(s.cost_micros), 0) FROM spend s WHERE s.workspace_id = w.id)::bigint
          FROM ws w
        UNION ALL
        SELECT 'members', w.id,
               (SELECT count(*) FROM workspace_memberships m WHERE m.workspace_id = w.id)::bigint
          FROM ws w
        UNION ALL
        SELECT 'workflows', w.id,
               (SELECT count(*) FROM workflows f WHERE f.workspace_id = w.id)::bigint
          FROM ws w
        UNION ALL
        SELECT 'storage_bytes', w.id,
               (coalesce((SELECT sum(pg_column_size(r.input)) FROM runs r
                           WHERE r.workspace_id = w.id), 0)
              + coalesce((SELECT sum(pg_column_size(s.output)) FROM runs r
                            JOIN steps s ON s.run_id = r.id
                           WHERE r.workspace_id = w.id), 0)
              + coalesce((SELECT sum(pg_column_size(x.data)) FROM workflow_samples x
                           WHERE x.workspace_id = w.id), 0)
              + coalesce((v_kb ->> w.id)::bigint, 0))::bigint
          FROM ws w
      )
      SELECT t.m, NULL::text, t.n FROM (
        SELECT 'runs'::text AS m, relay_plan_usage('runs', v_counters) AS n
        UNION ALL
        SELECT 'steps',
               coalesce((SELECT c.n FROM counted c WHERE c.meter = 'steps'), 0)
             + (SELECT count(*) FROM live_steps s WHERE s.started_at >= v_live_at)
        UNION ALL
        SELECT 'ai_spend_micros',
               coalesce((SELECT c.n FROM counted c WHERE c.meter = p_ai_meter), 0)
             + (SELECT coalesce(sum(s.cost_micros), 0) FROM spend s
                 WHERE s.created_at >= v_live_at)::bigint
        UNION ALL
        SELECT 'members', relay_plan_usage('members', v_counters)
        UNION ALL
        SELECT 'workspaces', relay_plan_usage('workspaces', v_counters)
        UNION ALL
        SELECT 'workflows', relay_plan_usage('workflows', v_counters)
        UNION ALL
        SELECT 'storage_bytes', (SELECT coalesce(sum(s.n), 0) FROM split s
                                  WHERE s.m = 'storage_bytes')::bigint
      ) t
      UNION ALL
      SELECT s.m, s.ws_id, s.n FROM split s;
    END
    $body$
  $f$, current_schema());
END
$$;
REVOKE ALL ON FUNCTION relay_org_usage(text, boolean, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION relay_org_usage(text, boolean, text) TO relay_api;
