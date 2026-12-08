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

-- The admin list and the per-workspace active count read only external keys.
CREATE INDEX keys_external_workspace
  ON prism.keys (workspace_id, created_at DESC)
  WHERE origin = 'external';

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'prism_gateway') THEN
    GRANT INSERT ON prism.keys TO prism_gateway;
    GRANT UPDATE (enabled, revoked_at) ON prism.keys TO prism_gateway;
  ELSE
    RAISE WARNING 'prism_gateway role is absent; grant it external key access after it is provisioned';
  END IF;
END
$$;
