-- Up Migration
-- REQ-756 with REQ-730. The free plan gained request limits after relay_create_org (0156) was
-- written, so a new org's plan row lacked them and fell back to the operator's default. This
-- redefines the function with the two keys and fills them into existing free rows that lack them.
SET lock_timeout = '5s';

DO $$
BEGIN
  -- As 0156's, with requests_per_window and api_key_requests_per_window in the free plan.
  EXECUTE format($f$
    CREATE OR REPLACE FUNCTION relay_create_org(
      p_user text, p_org_id text, p_name text, p_slug text, p_workspace_id text
    ) RETURNS text
      LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, %I, pg_temp
    AS $body$
    BEGIN
      PERFORM 1 FROM users WHERE id = p_user FOR NO KEY UPDATE;
      IF NOT FOUND THEN
        RETURN 'denied';
      END IF;
      IF (SELECT count(*) FROM org_memberships WHERE user_id = p_user AND role = 'owner') >= 20 THEN
        RETURN 'limit';
      END IF;
      PERFORM relay_lock_slug('org', NULL, p_slug);
      PERFORM relay_check_slug_free('org', p_org_id, p_slug);
      INSERT INTO organizations (id, name, slug) VALUES (p_org_id, p_name, p_slug);
      -- Kept equal to PLAN_CATALOG's free plan; a test compares the two.
      INSERT INTO org_plans (org_id, plan_key, limits) VALUES (p_org_id, 'free', jsonb_build_object(
        'runs_per_month', 1000, 'steps_per_month', 20000, 'members', 3, 'workspaces', 1,
        'workflows', 10, 'storage_bytes', 1073741824, 'retention_days', 7, 'running_jobs', 2,
        'queued_jobs', 100, 'requests_per_window', 1200, 'api_key_requests_per_window', 300));
      INSERT INTO org_memberships (user_id, org_id, role) VALUES (p_user, p_org_id, 'owner');
      INSERT INTO workspaces (id, org_id, name, slug)
        VALUES (p_workspace_id, p_org_id, 'Default workspace', 'default');
      INSERT INTO workspace_memberships (workspace_id, user_id, role)
        VALUES (p_workspace_id, p_user, 'owner');
      RETURN 'done';
    END
    $body$
  $f$, current_schema());
END
$$;

-- An org that already set either key keeps its value, a stored null too: the right side of || wins.
UPDATE org_plans
   SET limits = jsonb_build_object('requests_per_window', 1200, 'api_key_requests_per_window', 300)
                || limits,
       updated_at = now()
 WHERE plan_key = 'free'
   AND NOT (limits ? 'requests_per_window' AND limits ? 'api_key_requests_per_window');
