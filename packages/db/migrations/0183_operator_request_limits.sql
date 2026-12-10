-- Up Migration
-- REQ-780 with REQ-756 (D-2263). The operator's limits override also takes the plan's request
-- limits, so an org's request bucket and its keys' default can be set per org the way the counted
-- limits are. This redefines relay_operator_set_limits (0164) with a second key list checked to
-- the request range; everything else, the audit rows included, is as 0164's.
SET lock_timeout = '5s';

DO $$
BEGIN
  EXECUTE format($f$
    CREATE OR REPLACE FUNCTION relay_operator_set_limits(p_org_id text, p_override jsonb,
                                                         p_actor text, p_channel text,
                                                         p_request_id text)
      RETURNS text
      LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, %I, pg_temp
    AS $body$
    DECLARE
      -- planLimitsSchema's counted keys (REQ-750); a db test pins this list to the Zod schema.
      allowed CONSTANT text[] := ARRAY['runs_per_month', 'steps_per_month',
        'ai_spend_micros_per_month', 'members', 'workspaces', 'workflows', 'storage_bytes',
        'retention_days', 'running_jobs', 'queued_jobs'];
      -- Its request limits (REQ-756), 1 to 1,000,000; a db test pins this list too.
      request_keys CONSTANT text[] := ARRAY['requests_per_window',
        'api_key_requests_per_window'];
      before jsonb;
      k text;
      v jsonb;
    BEGIN
      PERFORM relay_operator_check_actor(p_actor, p_channel);
      IF p_override IS NOT NULL THEN
        IF jsonb_typeof(p_override) <> 'object' THEN
          RAISE EXCEPTION 'limits override must be an object' USING ERRCODE = '22023';
        END IF;
        -- Each value as planLimitsSchema takes it: null, or a whole number in range.
        FOR k, v IN SELECT * FROM jsonb_each(p_override) LOOP
          IF NOT (k = ANY (allowed) OR k = ANY (request_keys)) THEN
            RAISE EXCEPTION 'unknown plan limit %%', k USING ERRCODE = '22023';
          END IF;
          IF jsonb_typeof(v) = 'null' THEN
            CONTINUE;
          END IF;
          -- Counts run 0 to 2^53 - 1; retention_days 1 to 3650; requests 1 to 1,000,000.
          IF jsonb_typeof(v) <> 'number' OR v::text::numeric <> trunc(v::text::numeric)
             OR v::text::numeric < (CASE WHEN k = 'retention_days' OR k = ANY (request_keys)
                                         THEN 1 ELSE 0 END)
             OR v::text::numeric > (CASE WHEN k = 'retention_days' THEN 3650
                                         WHEN k = ANY (request_keys) THEN 1000000
                                         ELSE 9007199254740991 END) THEN
            RAISE EXCEPTION 'plan limit %% must be null or a whole number in range', k
              USING ERRCODE = '22023';
          END IF;
        END LOOP;
      END IF;
      IF NOT EXISTS (SELECT 1 FROM organizations WHERE id = p_org_id) THEN
        RETURN 'unknown_org';
      END IF;
      SELECT limits_override INTO before FROM org_plans WHERE org_id = p_org_id FOR UPDATE;
      IF NOT FOUND THEN
        RETURN 'no_plan';
      END IF;
      IF before IS NOT DISTINCT FROM p_override THEN
        RETURN 'unchanged';
      END IF;
      UPDATE org_plans SET limits_override = p_override, updated_at = now() WHERE org_id = p_org_id;
      INSERT INTO audit_events (workspace_id, actor_type, actor_id, channel, area, action,
                                target_type, target_id, outcome, summary, request_id)
      SELECT w.id, 'user', p_actor, p_channel, 'platform', 'org_limits_overridden', 'org',
             p_org_id, 'success',
             jsonb_build_object('operator', true, 'before', before, 'after', p_override),
             p_request_id
        FROM workspaces w WHERE w.org_id = p_org_id;
      RETURN 'set';
    END
    $body$
  $f$, current_schema());
END
$$;
-- CREATE OR REPLACE keeps 0164's grants: relay_api only, never PUBLIC or the worker.
