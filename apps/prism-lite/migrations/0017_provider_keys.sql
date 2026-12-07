-- Up Migration
SET LOCAL lock_timeout = '5s';

-- Each credential becomes one of its connection's keys (REQ-412). A NULL revoked_at is an active
-- key; the connection's secret_ref names the current one.
ALTER TABLE prism.provider_credentials
  ADD COLUMN connection_id uuid,
  ADD COLUMN key_last_four text CHECK (length(key_last_four) = 4),
  ADD COLUMN key_fingerprint text CHECK (key_fingerprint ~ '^[a-f0-9]{64}$'),
  ADD COLUMN created_at timestamptz NOT NULL DEFAULT now(),
  ADD COLUMN revoked_at timestamptz,
  ADD COLUMN last_error text CHECK (last_error IN ('auth_failed', 'probe_failed')),
  ADD COLUMN last_error_at timestamptz,
  ADD CONSTRAINT provider_credentials_error_time CHECK ((last_error IS NULL) = (last_error_at IS NULL));

UPDATE prism.provider_credentials s
SET connection_id = c.id, key_last_four = c.key_last_four, key_fingerprint = c.key_fingerprint
FROM prism.provider_connections c
WHERE c.workspace_id = s.workspace_id AND c.secret_ref = s.id;

ALTER TABLE prism.provider_credentials
  ALTER COLUMN connection_id SET NOT NULL,
  ALTER COLUMN key_last_four SET NOT NULL,
  ALTER COLUMN key_fingerprint SET NOT NULL,
  ADD FOREIGN KEY (workspace_id, connection_id)
    REFERENCES prism.provider_connections (workspace_id, id);

CREATE INDEX provider_credentials_connection
  ON prism.provider_credentials (workspace_id, connection_id, created_at DESC);

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'prism_gateway') THEN
    GRANT UPDATE (secret_ref, key_last_four, key_fingerprint) ON prism.provider_connections TO prism_gateway;
    GRANT UPDATE (revoked_at, last_error, last_error_at) ON prism.provider_credentials TO prism_gateway;
  ELSE
    RAISE WARNING 'prism_gateway role is absent; grant it provider key access after it is provisioned';
  END IF;
END
$$;
