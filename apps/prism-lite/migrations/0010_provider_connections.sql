-- Up Migration
SET LOCAL lock_timeout = '5s';

CREATE TABLE prism.provider_credentials (
  workspace_id text NOT NULL,
  id uuid NOT NULL,
  kek_id text NOT NULL,
  wrapped_key bytea NOT NULL,
  ciphertext bytea NOT NULL,
  PRIMARY KEY (workspace_id, id)
);

CREATE TABLE prism.provider_connections (
  workspace_id text NOT NULL,
  id uuid NOT NULL,
  provider text NOT NULL,
  base_url text NOT NULL,
  models text[] NOT NULL CHECK (cardinality(models) BETWEEN 1 AND 100),
  enabled boolean NOT NULL DEFAULT false,
  secret_ref uuid NOT NULL,
  key_last_four text NOT NULL CHECK (length(key_last_four) = 4),
  key_fingerprint text NOT NULL CHECK (key_fingerprint ~ '^[a-f0-9]{64}$'),
  PRIMARY KEY (workspace_id, id),
  UNIQUE (workspace_id, secret_ref),
  FOREIGN KEY (workspace_id, secret_ref) REFERENCES prism.provider_credentials (workspace_id, id)
);

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'prism_gateway') THEN
    GRANT SELECT, INSERT ON prism.provider_credentials TO prism_gateway;
    GRANT SELECT, INSERT, UPDATE (enabled) ON prism.provider_connections TO prism_gateway;
  ELSE
    RAISE WARNING 'prism_gateway role is absent; grant it provider connection access after it is provisioned';
  END IF;
END
$$;

ALTER TABLE prism.keys ADD COLUMN workspace_id text;
