-- Up Migration
-- REQ-423, D-1610: keys an admin mints for apps outside Relay. They are always a workspace's,
-- carry a label, and stay one pass like Relay's own keys. Revoking one also disables it.
SET LOCAL lock_timeout = '5s';

ALTER TABLE prism.keys
  DROP CONSTRAINT keys_origin_check,
  ADD CONSTRAINT keys_origin_check CHECK (origin IN ('relay', 'showcase', 'external')),
  ADD COLUMN label text CHECK (char_length(label) BETWEEN 1 AND 100),
  ADD COLUMN revoked_at timestamptz,
  ADD CONSTRAINT keys_external_shape CHECK (
    origin <> 'external' OR (
      workspace_id IS NOT NULL AND label IS NOT NULL
      AND max_retries = 0 AND NOT semantic_cache AND NOT stream
    )
  ),
  ADD CONSTRAINT keys_revoked_disabled CHECK (revoked_at IS NULL OR NOT enabled);

-- The admin list reads a workspace's external keys newest first; the mint's count reads only
-- the active ones, so revoked keys piling up don't slow it.
CREATE INDEX keys_external_workspace
  ON prism.keys (workspace_id, created_at DESC)
  WHERE origin = 'external';
CREATE INDEX keys_external_active
  ON prism.keys (workspace_id)
  WHERE origin = 'external' AND revoked_at IS NULL;

DO $$
BEGIN
  -- Same guards as 0019: a definer function must only ever touch the migration owner's table,
  -- the gateway login must not write it directly, and no trigger may run inside the function.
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
        OR has_any_column_privilege(r.oid, 'prism.keys', 'INSERT, UPDATE')
      )
  ) THEN
    RAISE EXCEPTION 'prism_gateway must not write prism.keys directly (RUNBOOK)';
  END IF;
  IF EXISTS (
    SELECT 1 FROM pg_trigger WHERE tgrelid = 'prism.keys'::regclass AND NOT tgisinternal
  ) THEN
    RAISE EXCEPTION 'prism.keys must have no triggers before the external key functions are added (RUNBOOK)';
  END IF;
END
$$;

-- The gateway login gets no write on prism.keys: these two functions are its only way to add an
-- external key or revoke one, so it can't make a key of another origin, change a hash, routes or
-- limits, or bring a revoked key back. They hold the api's own bounds and the limit of 20 active
-- keys, under the per-workspace lock.
CREATE FUNCTION prism.mint_external_key(
  p_key_id text,
  p_key_hash text,
  p_workspace_id text,
  p_label text,
  p_routes text[],
  p_rpm_limit integer,
  p_monthly_budget_micros bigint
)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
SET lock_timeout = '5s'
AS $$
BEGIN
  -- Under REPEATABLE READ the count below would read a snapshot taken before the lock.
  IF current_setting('transaction_isolation') <> 'read committed' THEN
    RAISE EXCEPTION 'mint_external_key needs READ COMMITTED' USING ERRCODE = '25001';
  END IF;
  IF p_key_id IS NULL
    OR p_key_id !~ '^ext_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN
    RAISE EXCEPTION 'invalid external key id' USING ERRCODE = '22023';
  END IF;
  IF p_key_hash IS NULL OR p_key_hash !~ '^[0-9a-f]{64}$' THEN
    RAISE EXCEPTION 'invalid key hash' USING ERRCODE = '22023';
  END IF;
  IF p_workspace_id IS NULL OR p_workspace_id !~ '^[A-Za-z0-9][A-Za-z0-9_-]{0,99}$' THEN
    RAISE EXCEPTION 'invalid workspace id' USING ERRCODE = '22023';
  END IF;
  IF p_label IS NULL OR char_length(p_label) NOT BETWEEN 1 AND 100 OR p_label <> btrim(p_label) THEN
    RAISE EXCEPTION 'invalid label' USING ERRCODE = '22023';
  END IF;
  IF p_routes IS NULL OR cardinality(p_routes) NOT BETWEEN 1 AND 20
    OR array_ndims(p_routes) <> 1
    OR EXISTS (
      SELECT 1 FROM unnest(p_routes) AS r(route)
      WHERE route IS NULL
        OR route !~ '^[A-Za-z0-9][A-Za-z0-9._:-]{0,99}/[A-Za-z0-9][A-Za-z0-9._:/-]{0,199}$'
    )
    OR (SELECT count(DISTINCT route) FROM unnest(p_routes) AS r(route)) <> cardinality(p_routes)
  THEN
    RAISE EXCEPTION 'invalid routes' USING ERRCODE = '22023';
  END IF;
  IF p_rpm_limit IS NULL OR p_rpm_limit NOT BETWEEN 1 AND 10000 THEN
    RAISE EXCEPTION 'invalid rpm limit' USING ERRCODE = '22023';
  END IF;
  IF p_monthly_budget_micros IS NULL
    OR p_monthly_budget_micros NOT BETWEEN 0 AND 1000000000000 THEN
    RAISE EXCEPTION 'invalid monthly budget' USING ERRCODE = '22023';
  END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('prism.keys:' || p_workspace_id, 0));
  IF (
    SELECT count(*) FROM prism.keys
    WHERE origin = 'external' AND workspace_id = p_workspace_id AND revoked_at IS NULL
  ) >= 20 THEN
    RETURN false;
  END IF;
  INSERT INTO prism.keys (
    id, key_hash, enabled, allowed_models, rpm_limit, monthly_budget_micros,
    origin, workspace_id, label
  )
  VALUES (
    p_key_id, p_key_hash, true, p_routes, p_rpm_limit, p_monthly_budget_micros,
    'external', p_workspace_id, p_label
  );
  RETURN true;
END
$$;

-- Only ever sets revoked_at from empty to now, and keeps the first time on a repeat.
CREATE FUNCTION prism.revoke_external_key(p_workspace_id text, p_key_id text)
RETURNS boolean
LANGUAGE sql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
SET lock_timeout = '5s'
AS $$
  WITH changed AS (
    UPDATE prism.keys
    SET enabled = false, revoked_at = coalesce(revoked_at, now())
    WHERE id = p_key_id AND workspace_id = p_workspace_id AND origin = 'external'
    RETURNING 1
  )
  SELECT EXISTS (SELECT 1 FROM changed)
$$;

REVOKE ALL ON FUNCTION prism.mint_external_key(text, text, text, text, text[], integer, bigint)
  FROM PUBLIC;
REVOKE ALL ON FUNCTION prism.revoke_external_key(text, text) FROM PUBLIC;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'prism_gateway') THEN
    GRANT EXECUTE ON FUNCTION
      prism.mint_external_key(text, text, text, text, text[], integer, bigint),
      prism.revoke_external_key(text, text)
      TO prism_gateway;
  ELSE
    RAISE WARNING 'prism_gateway role is absent; grant it the external key functions after it is provisioned';
  END IF;
END
$$;
