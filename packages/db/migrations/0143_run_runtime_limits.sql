-- Up Migration
-- REQ-765. A run carries its org plan's runtime limits from the moment it is created: a code step's
-- time and memory, and the extension node types the org may run. The worker can't read plans
-- (0136), so an owner's function looks the plan up, and a trigger stamps it on every insert, so
-- no trigger path (api, schedule, child run, re-run) can leave it out. Null when the plan sets
-- none of them, so single mode's runs are as before. The stamp is fixed once written.
SET lock_timeout = '5s';

ALTER TABLE runs ADD COLUMN runtime_limits jsonb
  CHECK (runtime_limits IS NULL OR jsonb_typeof(runtime_limits) = 'object');

DO $$
BEGIN
  EXECUTE format($f$
    CREATE FUNCTION relay_run_runtime_limits(ws text) RETURNS jsonb
      LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, %I, pg_temp
    AS $body$
      SELECT NULLIF(jsonb_strip_nulls(jsonb_build_object(
               'code_step_time_ms', p.limits -> 'code_step_time_ms',
               'code_step_memory_bytes', p.limits -> 'code_step_memory_bytes',
               'extension_nodes', p.limits -> 'extension_nodes')), '{}'::jsonb)
        FROM workspaces w
        JOIN org_plans p ON p.org_id = w.org_id
       WHERE w.id = ws
    $body$
  $f$, current_schema());
  EXECUTE format($f$
    CREATE FUNCTION relay_runs_runtime_limits() RETURNS trigger
      LANGUAGE plpgsql SET search_path = pg_catalog, %I, pg_temp
    AS $body$
    BEGIN
      IF TG_OP = 'INSERT' THEN
        NEW.runtime_limits := relay_run_runtime_limits(NEW.workspace_id);
      ELSIF NEW.runtime_limits IS DISTINCT FROM OLD.runtime_limits THEN
        RAISE EXCEPTION 'a run''s runtime limits are fixed when it is created'
          USING ERRCODE = 'check_violation';
      END IF;
      RETURN NEW;
    END;
    $body$
  $f$, current_schema());
END
$$;
REVOKE ALL ON FUNCTION relay_run_runtime_limits(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION relay_run_runtime_limits(text) TO relay_api;

CREATE TRIGGER runs_runtime_limits
  BEFORE INSERT OR UPDATE OF runtime_limits ON runs
  FOR EACH ROW EXECUTE FUNCTION relay_runs_runtime_limits();
