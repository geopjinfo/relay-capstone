-- Up Migration
-- REQ-765 part two. The run's stamp (0154) also carries the plan's agent_turns, the most turns,
-- and so tool calls, an agent step may take. Same function, one more key, same range checks.
SET lock_timeout = '5s';

DO $$
BEGIN
  EXECUTE format($f$
    CREATE OR REPLACE FUNCTION relay_runs_runtime_limits() RETURNS trigger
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
        'agent_turns',
          CASE WHEN jsonb_typeof(l -> 'agent_turns') = 'number'
                AND (l ->> 'agent_turns') ~ '^[0-9]{1,2}$'
                AND (l ->> 'agent_turns')::int BETWEEN 1 AND 20
               THEN l -> 'agent_turns' END,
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
