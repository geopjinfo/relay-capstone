-- Up Migration
-- REQ-752 part three, D-2239. In multi mode an AI step on the operator's key holds its most
-- expensive outcome against the org plan's ai_spend_micros_per_month as well as the workspace's
-- budgets (REQ-417). The worker can't read plans (REQ-750) and holds and spend are counted across
-- every workspace of the org, so this owner's function answers the one org's limit, what its
-- workspaces booked in ai_cost_ledger this UTC month, and the live holds of every other attempt.
-- It takes the org's hold lock first, so two workers can't both fit into the last of the limit;
-- the caller takes the workspace's budget lock after it, always in that order.
-- No plan row, or no limit on the key, answers no row and locks nothing.
SET lock_timeout = '5s';

DO $$
BEGIN
  EXECUTE format($f$
    CREATE FUNCTION relay_plan_ai_spend(
      p_workspace_id text, p_run_id text, p_step_seq integer, p_attempt integer)
      RETURNS TABLE (plan_limit bigint, spent bigint, held bigint)
      LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, %I, pg_temp
    AS $body$
    DECLARE
      v_org text;
      v_raw jsonb;
      v_limit bigint;
      v_month timestamptz := date_trunc('month', now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC';
    BEGIN
      SELECT w.org_id, p.limits -> 'ai_spend_micros_per_month' INTO v_org, v_raw
        FROM workspaces w LEFT JOIN org_plans p ON p.org_id = w.org_id
       WHERE w.id = p_workspace_id;
      IF v_raw IS NULL OR jsonb_typeof(v_raw) = 'null' THEN
        RETURN;
      END IF;
      -- A stored limit that isn't a whole number fails the read, never counts as unlimited.
      IF jsonb_typeof(v_raw) <> 'number' OR NOT (v_raw #>> '{}') ~ '^[0-9]{1,18}$' THEN
        RAISE EXCEPTION 'the plan of org %% has an unreadable ai_spend_micros_per_month', v_org
          USING ERRCODE = '22023';
      END IF;
      v_limit := (v_raw #>> '{}')::bigint;
      PERFORM pg_advisory_xact_lock(hashtextextended('relay.ai_plan_holds:' || v_org, 0));
      RETURN QUERY
        SELECT v_limit,
          (SELECT coalesce(sum(l.cost_micros), 0)::bigint
             FROM workspaces w JOIN ai_cost_ledger l ON l.workspace_id = w.id
            WHERE w.org_id = v_org AND l.created_at >= v_month),
          (SELECT coalesce(sum(h.hold_micros), 0)::bigint
             FROM workspaces w JOIN ai_budget_holds h ON h.workspace_id = w.id
            WHERE w.org_id = v_org AND h.expires_at > now()
              AND NOT (h.run_id = p_run_id AND h.step_seq = p_step_seq
                       AND h.attempt = p_attempt));
    END
    $body$
  $f$, current_schema());
END
$$;
REVOKE ALL ON FUNCTION relay_plan_ai_spend(text, text, integer, integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION relay_plan_ai_spend(text, text, integer, integer) TO relay_worker;
