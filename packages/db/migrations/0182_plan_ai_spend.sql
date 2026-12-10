-- Up Migration
-- REQ-752 part three, D-2260, D-2261. In multi mode an AI step on the operator's key holds its
-- most expensive outcome against the org plan's ai_spend_micros_per_month as well as the
-- workspace's budgets (REQ-417). The limit caps the operator's money, so only operator-key spend
-- counts: the ledger's operator_key rows (0166) and the live holds taken against the plan. The
-- worker can't read plans (REQ-750) and both are counted across every workspace of the org, so
-- this owner's function answers the one org's limit, spend and holds.
-- It takes the org's hold lock first, so two workers can't both fit into the last of the limit;
-- the caller takes the workspace's budget lock after it, always in that order.
-- No plan row, or no limit on the key, answers no row and locks nothing.
SET lock_timeout = '5s';

-- Marks a hold checked against the plan, so a hold for a step on the org's own key, taken for
-- the workspace's budgets alone, never counts against the plan. A constant default: no rewrite.
ALTER TABLE ai_budget_holds ADD COLUMN plan_hold boolean NOT NULL DEFAULT false;

DO $$
BEGIN
  EXECUTE format($f$
    CREATE FUNCTION relay_plan_ai_spend(
      p_workspace_id text, p_run_id text, p_step_seq integer, p_attempt integer)
      RETURNS TABLE (readable boolean, plan_limit bigint, spent bigint, held bigint)
      LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, %I, pg_temp
    AS $body$
    DECLARE
      v_org text;
      v_raw jsonb;
      v_limit bigint;
      v_month timestamptz := date_trunc('month', now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC';
    BEGIN
      -- Only the workspace the transaction acts in, so a worker can't ask about another org.
      IF p_workspace_id IS DISTINCT FROM current_setting('relay.workspace_id', true) THEN
        RAISE EXCEPTION 'relay_plan_ai_spend: %% is not the transaction''s workspace', p_workspace_id
          USING ERRCODE = '42501';
      END IF;
      SELECT w.org_id, p.limits -> 'ai_spend_micros_per_month' INTO v_org, v_raw
        FROM workspaces w LEFT JOIN org_plans p ON p.org_id = w.org_id
       WHERE w.id = p_workspace_id;
      IF v_raw IS NULL OR jsonb_typeof(v_raw) = 'null' THEN
        RETURN;
      END IF;
      -- A stored limit that isn't a whole number is answered as unreadable, never as unlimited,
      -- so the worker fails the step for good rather than throwing in its checkpoint.
      IF jsonb_typeof(v_raw) <> 'number' OR NOT (v_raw #>> '{}') ~ '^[0-9]{1,18}$' THEN
        RETURN QUERY SELECT false, NULL::bigint, NULL::bigint, NULL::bigint;
        RETURN;
      END IF;
      v_limit := (v_raw #>> '{}')::bigint;
      PERFORM pg_advisory_xact_lock(hashtextextended('relay.ai_plan_holds:' || v_org, 0));
      RETURN QUERY
        SELECT true, v_limit,
          (SELECT coalesce(sum(l.cost_micros), 0)::bigint
             FROM workspaces w JOIN ai_cost_ledger l ON l.workspace_id = w.id
            WHERE w.org_id = v_org AND l.created_at >= v_month AND l.operator_key),
          (SELECT coalesce(sum(h.hold_micros), 0)::bigint
             FROM workspaces w JOIN ai_budget_holds h ON h.workspace_id = w.id
            WHERE w.org_id = v_org AND h.plan_hold AND h.expires_at > now()
              AND NOT (h.run_id = p_run_id AND h.step_seq = p_step_seq
                       AND h.attempt = p_attempt));
    END
    $body$
  $f$, current_schema());
END
$$;
REVOKE ALL ON FUNCTION relay_plan_ai_spend(text, text, integer, integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION relay_plan_ai_spend(text, text, integer, integer) TO relay_worker;
