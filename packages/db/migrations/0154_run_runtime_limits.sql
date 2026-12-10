-- Up Migration
-- REQ-765. A run carries its org plan's runtime limits from the moment it is created: a code step's
-- time and memory, and the extension node types the org may run. The worker can't read plans
-- (0136), so an owner's function looks the plan up, and a trigger stamps it on every insert, so
-- no trigger path (api, schedule, child run, re-run) can leave it out. Null when the plan sets
-- none of them, so single mode's runs are as before. The stamp is fixed once written.
SET lock_timeout = '5s';

ALTER TABLE runs ADD COLUMN runtime_limits jsonb;
-- NOT VALID: every existing row is null, so the check needn't scan runs under the lock.
ALTER TABLE runs ADD CONSTRAINT runs_runtime_limits_object
  CHECK (runtime_limits IS NULL OR jsonb_typeof(runtime_limits) = 'object') NOT VALID;

-- SECURITY DEFINER: the api role reads only its own org's plan row, and the trigger needs the
-- run's. It reads nothing else, and only a run insert can call it. Each key is copied only when
-- it holds the range REQ-765 allows, so a plan stored off-shape can't wedge a run's parse.
DO $$
BEGIN
  EXECUTE format($f$
    CREATE FUNCTION relay_runs_runtime_limits() RETURNS trigger
      LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, %I, pg_temp
    AS $body$
    DECLARE
      l jsonb;
    BEGIN
      IF TG_OP = 'UPDATE' THEN
        IF NEW.runtime_limits IS DISTINCT FROM OLD.runtime_limits THEN
          RAISE EXCEPTION 'a run''s runtime limits are fixed when it is created'
            USING ERRCODE = 'check_violation';
        END IF;
        RETURN NEW;
      END IF;
      -- A recovery continues its source run, so it keeps the limits that run started under.
      IF NEW.recovery_of IS NOT NULL THEN
        SELECT r.runtime_limits INTO NEW.runtime_limits FROM runs r
         WHERE r.id = NEW.recovery_of AND r.workspace_id = NEW.workspace_id;
        RETURN NEW;
      END IF;
      SELECT p.limits INTO l
        FROM workspaces w JOIN org_plans p ON p.org_id = w.org_id
       WHERE w.id = NEW.workspace_id;
      NEW.runtime_limits := NULLIF(jsonb_strip_nulls(jsonb_build_object(
        'code_step_time_ms',
          CASE WHEN jsonb_typeof(l -> 'code_step_time_ms') = 'number'
                AND (l ->> 'code_step_time_ms') ~ '^[0-9]{1,5}$'
                AND (l ->> 'code_step_time_ms')::int BETWEEN 1 AND 60000
               THEN l -> 'code_step_time_ms' END,
        'code_step_memory_bytes',
          CASE WHEN jsonb_typeof(l -> 'code_step_memory_bytes') = 'number'
                AND (l ->> 'code_step_memory_bytes') ~ '^[0-9]{1,10}$'
                AND (l ->> 'code_step_memory_bytes')::bigint BETWEEN 1048576 AND 1073741824
               THEN l -> 'code_step_memory_bytes' END,
        'extension_nodes',
          CASE WHEN jsonb_typeof(l -> 'extension_nodes') = 'array'
                AND jsonb_array_length(l -> 'extension_nodes') <= 64
                AND NOT EXISTS (
                  SELECT 1 FROM jsonb_array_elements(l -> 'extension_nodes') e
                   WHERE jsonb_typeof(e) <> 'string' OR NOT (e #>> '{}') ~ '^[a-z][a-z0-9_]{0,39}$')
               THEN l -> 'extension_nodes' END)), '{}'::jsonb);
      RETURN NEW;
    END;
    $body$
  $f$, current_schema());
END
$$;
REVOKE ALL ON FUNCTION relay_runs_runtime_limits() FROM PUBLIC;
CREATE TRIGGER runs_runtime_limits
  BEFORE INSERT OR UPDATE OF runtime_limits ON runs
  FOR EACH ROW EXECUTE FUNCTION relay_runs_runtime_limits();
