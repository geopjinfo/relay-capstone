-- Up Migration
-- REQ-416: each workspace's run key, the one gateway key Relay's worker uses for that workspace's
-- routes. The gateway login can't write prism.keys; this function is its only way to add a key,
-- and it can only make a route-only, one-pass key bound to one workspace.
SET LOCAL lock_timeout = '5s';

DO $$
BEGIN
  -- Same guard as 0005: a definer function must only ever touch the migration owner's table.
  IF NOT EXISTS (
    SELECT 1 FROM pg_class
    WHERE relnamespace = 'prism'::regnamespace AND relname = 'keys' AND relkind = 'r'
      AND relowner = current_user::regrole
  ) THEN
    RAISE EXCEPTION 'prism.keys must belong to the Prism migration owner';
  END IF;
  IF EXISTS (
    SELECT 1 FROM pg_roles r
    WHERE r.rolname = 'prism_gateway'
      AND (
        has_table_privilege(r.oid, 'prism.keys', 'INSERT, UPDATE, DELETE, TRUNCATE, TRIGGER')
        -- A column grant alone would also let it write keys.
        OR has_any_column_privilege(r.oid, 'prism.keys', 'INSERT, UPDATE')
      )
  ) THEN
    RAISE EXCEPTION 'prism_gateway must not write prism.keys directly (RUNBOOK)';
  END IF;
  -- A trigger on the table would run as its owner inside the definer function.
  IF EXISTS (
    SELECT 1 FROM pg_trigger WHERE tgrelid = 'prism.keys'::regclass AND NOT tgisinternal
  ) THEN
    RAISE EXCEPTION 'prism.keys must have no triggers before set_run_key is added (RUNBOOK)';
  END IF;
END
$$;

CREATE FUNCTION prism.set_run_key(
  p_workspace_id text,
  p_key_hash text,
  p_rpm_limit integer,
  p_monthly_budget_micros bigint
)
RETURNS text
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog
SET lock_timeout = '5s'
AS $$
DECLARE
  key_id text;
BEGIN
  IF p_workspace_id IS NULL OR p_workspace_id !~ '^[A-Za-z0-9][A-Za-z0-9_-]{0,99}$' THEN
    RAISE EXCEPTION 'invalid workspace id' USING ERRCODE = '22023';
  END IF;
  IF p_key_hash IS NULL OR p_key_hash !~ '^[0-9a-f]{64}$' THEN
    RAISE EXCEPTION 'invalid key hash' USING ERRCODE = '22023';
  END IF;
  IF p_rpm_limit IS NULL OR p_rpm_limit NOT BETWEEN 1 AND 100000 THEN
    RAISE EXCEPTION 'invalid rpm limit' USING ERRCODE = '22023';
  END IF;
  IF p_monthly_budget_micros IS NULL
    OR p_monthly_budget_micros NOT BETWEEN 0 AND 1000000000000 THEN
    RAISE EXCEPTION 'invalid monthly budget' USING ERRCODE = '22023';
  END IF;
  key_id := 'run:' || p_workspace_id;
  -- One run key per workspace: the same id keeps its usage month, a new hash retires the old key.
  INSERT INTO prism.keys AS k (
    id, key_hash, enabled, allowed_models, rpm_limit, monthly_budget_micros,
    origin, max_retries, semantic_cache, stream, workspace_id
  )
  VALUES (
    key_id, p_key_hash, true, ARRAY['@routes'], p_rpm_limit, p_monthly_budget_micros,
    'relay', 0, false, false, p_workspace_id
  )
  ON CONFLICT (id) DO UPDATE SET
    key_hash = EXCLUDED.key_hash,
    enabled = true,
    allowed_models = EXCLUDED.allowed_models,
    rpm_limit = EXCLUDED.rpm_limit,
    monthly_budget_micros = EXCLUDED.monthly_budget_micros,
    origin = 'relay',
    max_retries = 0,
    semantic_cache = false,
    stream = false
  -- An operator key that happens to use the id is never taken over.
  WHERE k.workspace_id = EXCLUDED.workspace_id AND k.allowed_models = ARRAY['@routes'];
  IF NOT FOUND THEN
    RAISE EXCEPTION 'key id % is taken by another key', key_id USING ERRCODE = '23505';
  END IF;
  RETURN key_id;
END
$$;

REVOKE ALL ON FUNCTION prism.set_run_key(text, text, integer, bigint) FROM PUBLIC;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'prism_gateway') THEN
    GRANT EXECUTE ON FUNCTION prism.set_run_key(text, text, integer, bigint) TO prism_gateway;
  ELSE
    RAISE WARNING 'prism_gateway role is absent; grant it EXECUTE on prism.set_run_key after it is provisioned';
  END IF;
END
$$;
