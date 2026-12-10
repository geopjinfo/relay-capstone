-- Up Migration
-- The platform operator (REQ-780, D-2180 to D-2182). The operator is named in the api's env, not
-- in any org, so it has no membership and no workspace; everything it reads or changes goes
-- through the definer functions below, which see every org's metadata, plan and usage counters
-- but never a workflow, run, step or secret. Each change is written to the audit chain of every
-- workspace of the org, in the same transaction, so the org's admins see what was done to it.
SET lock_timeout = '5s';

-- The operator's per-org limits, laid over the plan's (D-2182): a key here wins, null included
-- (no limit). Billing (relay_billing_apply) replaces `limits` and never touches this column.
ALTER TABLE org_plans ADD COLUMN limits_override jsonb
  CONSTRAINT org_plans_limits_override_object
  CHECK (limits_override IS NULL OR jsonb_typeof(limits_override) = 'object');

-- A suspended org starts no new runs (D-2181). One row while suspended; unsuspending deletes it.
CREATE TABLE org_suspensions (
  org_id        text PRIMARY KEY REFERENCES organizations (id),
  suspended_at  timestamptz NOT NULL DEFAULT now(),
  reason        text NOT NULL CHECK (char_length(reason) BETWEEN 1 AND 500),
  suspended_by  text NOT NULL CHECK (char_length(suspended_by) BETWEEN 1 AND 128)
);

-- The api reads its own org's row at trigger time; only the functions below write it.
GRANT SELECT ON org_suspensions TO relay_api;
ALTER TABLE org_suspensions ENABLE ROW LEVEL SECURITY;
CREATE POLICY org_suspensions_api ON org_suspensions FOR SELECT TO relay_api USING (true);
CREATE POLICY org_suspensions_api_org ON org_suspensions AS RESTRICTIVE FOR ALL TO relay_api
  USING (org_id IN (SELECT org_id FROM workspaces WHERE id = current_setting('relay.workspace_id', true)))
  WITH CHECK (org_id IN (SELECT org_id FROM workspaces WHERE id = current_setting('relay.workspace_id', true)));

DO $$
BEGIN
  -- The callers' checks, repeated here because any code running as relay_api can call the
  -- functions below (D-2180): an operator's user id and an operator channel, else 22023.
  EXECUTE format($f$
    CREATE FUNCTION relay_operator_check_actor(p_actor text, p_channel text)
      RETURNS void
      LANGUAGE plpgsql SET search_path = pg_catalog, %I, pg_temp
    AS $body$
    BEGIN
      IF p_actor IS NULL OR p_actor !~ '^usr_[A-Za-z0-9_-]{1,64}$' THEN
        RAISE EXCEPTION 'operator actor must be a user id (usr_...)' USING ERRCODE = '22023';
      END IF;
      IF p_channel IS NULL OR p_channel NOT IN ('console', 'api', 'cli') THEN
        RAISE EXCEPTION 'operator channel must be console, api or cli' USING ERRCODE = '22023';
      END IF;
    END
    $body$
  $f$, current_schema());

  -- Orgs in id order after `p_after`, or the one `p_org_id` names: metadata, plan, state, counts
  -- and usage summed from `p_since`. Counts only: nothing inside a workspace is returned.
  EXECUTE format($f$
    CREATE FUNCTION relay_operator_orgs(p_org_id text, p_after text, p_limit integer, p_since date)
      RETURNS TABLE (org_id text, name text, created_at timestamptz, plan_key text, limits jsonb,
                     limits_override jsonb, suspended_at timestamptz, suspended_reason text,
                     workspaces bigint, members bigint, runs bigint, steps bigint,
                     ai_spend_micros bigint)
      LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, %I, pg_temp
    AS $body$
      SELECT o.id, o.name, o.created_at, p.plan_key, p.limits, p.limits_override,
             s.suspended_at, s.reason,
             (SELECT count(*) FROM workspaces w WHERE w.org_id = o.id),
             (SELECT count(*) FROM org_memberships m WHERE m.org_id = o.id),
             coalesce(u.runs, 0), coalesce(u.steps, 0), coalesce(u.ai_spend_micros, 0)
        FROM organizations o
        LEFT JOIN org_plans p ON p.org_id = o.id
        LEFT JOIN org_suspensions s ON s.org_id = o.id
        LEFT JOIN LATERAL (
          SELECT sum(d.value) FILTER (WHERE d.meter = 'runs')::bigint AS runs,
                 sum(d.value) FILTER (WHERE d.meter = 'steps')::bigint AS steps,
                 sum(d.value) FILTER (WHERE d.meter = 'ai_spend_micros')::bigint AS ai_spend_micros
            FROM org_usage_daily d WHERE d.org_id = o.id AND d.day >= p_since
        ) u ON true
       WHERE (p_org_id IS NULL OR o.id = p_org_id)
         AND (p_after IS NULL OR o.id > p_after)
       ORDER BY o.id
       -- 201: a page of 200 plus the one row that tells the caller another page follows.
       LIMIT least(greatest(p_limit, 1), 201)
    $body$
  $f$, current_schema());

  -- Sets or clears (null) an org's limits override. 'unknown_org', 'no_plan' (nothing to lay it
  -- over), 'unchanged', or 'set' with one audit row per workspace of the org.
  EXECUTE format($f$
    CREATE FUNCTION relay_operator_set_limits(p_org_id text, p_override jsonb, p_actor text,
                                              p_channel text, p_request_id text)
      RETURNS text
      LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, %I, pg_temp
    AS $body$
    DECLARE
      -- planLimitsSchema's keys (REQ-750); a db test pins this list to the Zod schema.
      allowed CONSTANT text[] := ARRAY['runs_per_month', 'steps_per_month',
        'ai_spend_micros_per_month', 'members', 'workspaces', 'workflows', 'storage_bytes',
        'retention_days', 'running_jobs', 'queued_jobs'];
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
          IF NOT k = ANY (allowed) THEN
            RAISE EXCEPTION 'unknown plan limit %%', k USING ERRCODE = '22023';
          END IF;
          IF jsonb_typeof(v) = 'null' THEN
            CONTINUE;
          END IF;
          -- Counts run 0 to 2^53 - 1; retention_days 1 to 3650, as a workspace's own (0028).
          IF jsonb_typeof(v) <> 'number' OR v::text::numeric <> trunc(v::text::numeric)
             OR v::text::numeric < (CASE WHEN k = 'retention_days' THEN 1 ELSE 0 END)
             OR v::text::numeric > (CASE WHEN k = 'retention_days' THEN 3650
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

  -- Suspends (with a reason) or unsuspends an org. 'unknown_org', 'unchanged', or 'suspended' /
  -- 'unsuspended' with one audit row per workspace of the org.
  EXECUTE format($f$
    CREATE FUNCTION relay_operator_suspend(p_org_id text, p_suspend boolean, p_reason text,
                                           p_actor text, p_channel text, p_request_id text)
      RETURNS text
      LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, %I, pg_temp
    AS $body$
    DECLARE
      result text;
    BEGIN
      PERFORM relay_operator_check_actor(p_actor, p_channel);
      IF NOT EXISTS (SELECT 1 FROM organizations WHERE id = p_org_id) THEN
        RETURN 'unknown_org';
      END IF;
      IF p_suspend THEN
        INSERT INTO org_suspensions (org_id, reason, suspended_by)
        VALUES (p_org_id, p_reason, p_actor) ON CONFLICT (org_id) DO NOTHING;
        result := 'suspended';
      ELSE
        DELETE FROM org_suspensions WHERE org_id = p_org_id;
        result := 'unsuspended';
      END IF;
      IF NOT FOUND THEN
        RETURN 'unchanged';
      END IF;
      INSERT INTO audit_events (workspace_id, actor_type, actor_id, channel, area, action,
                                target_type, target_id, outcome, summary, request_id)
      SELECT w.id, 'user', p_actor, p_channel, 'platform',
             CASE WHEN p_suspend THEN 'org_suspended' ELSE 'org_unsuspended' END, 'org',
             p_org_id, 'success',
             jsonb_strip_nulls(jsonb_build_object('operator', true,
               'reason', CASE WHEN p_suspend THEN p_reason END)),
             p_request_id
        FROM workspaces w WHERE w.org_id = p_org_id;
      RETURN result;
    END
    $body$
  $f$, current_schema());
END
$$;
REVOKE ALL ON FUNCTION relay_operator_check_actor(text, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION relay_operator_orgs(text, text, integer, date) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION relay_operator_orgs(text, text, integer, date) TO relay_api;
REVOKE ALL ON FUNCTION relay_operator_set_limits(text, jsonb, text, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION relay_operator_set_limits(text, jsonb, text, text, text) TO relay_api;
REVOKE ALL ON FUNCTION relay_operator_suspend(text, boolean, text, text, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION relay_operator_suspend(text, boolean, text, text, text, text) TO relay_api;
