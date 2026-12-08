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

-- The gateway login gets no write on prism.keys: these two functions are its only way to add an
-- external key or revoke one, so it can't make a key of another origin, change a hash, routes or
-- limits, or bring a revoked key back. The limit lives here, under the per-workspace lock.
CREATE FUNCTION prism.mint_external_key(
  key_id text,
  hash text,
  workspace text,
  key_label text,
  routes text[],
  rpm integer,
  budget_micros bigint
)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF key_id IS NULL OR key_id NOT LIKE 'ext\_%' THEN
    RAISE EXCEPTION 'external key ids start with ext_' USING ERRCODE = '22023';
  END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('prism.keys:' || workspace, 0));
  IF (
    SELECT count(*) FROM prism.keys
    WHERE origin = 'external' AND workspace_id = workspace AND revoked_at IS NULL
  ) >= 20 THEN
    RETURN false;
  END IF;
  INSERT INTO prism.keys (
    id, key_hash, enabled, allowed_models, rpm_limit, monthly_budget_micros,
    origin, workspace_id, label
  )
  VALUES (key_id, hash, true, routes, rpm, budget_micros, 'external', workspace, key_label);
  RETURN true;
END
$$;

-- Only ever sets revoked_at from empty to now, and keeps the first time on a repeat.
CREATE FUNCTION prism.revoke_external_key(workspace text, key_id text)
RETURNS boolean
LANGUAGE sql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
  WITH changed AS (
    UPDATE prism.keys
    SET enabled = false, revoked_at = coalesce(revoked_at, now())
    WHERE id = key_id AND workspace_id = workspace AND origin = 'external'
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
