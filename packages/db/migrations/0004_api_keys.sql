-- Up Migration
-- API keys (REQ-212, D-283). Only a SHA-256 of the secret is stored; the prefix finds a key in
-- logs and in the console without revealing it. Expand only.
SET lock_timeout = '5s';

CREATE TABLE api_keys (
  id                  text PRIMARY KEY CHECK (id ~ '^key_'),
  workspace_id        text NOT NULL REFERENCES workspaces (id),
  name                text NOT NULL CHECK (length(name) BETWEEN 1 AND 100),
  -- `rly_<env>_` plus the first 8 characters of the random part. The shape check means a whole
  -- key passed here by mistake is refused instead of stored in clear.
  prefix              text NOT NULL CHECK (prefix ~ '^rly_(live|test)_[0-9A-Za-z]{8}$'),
  secret_sha256       bytea NOT NULL CHECK (length(secret_sha256) = 32),
  scopes              text[] NOT NULL CHECK (
    cardinality(scopes) >= 1
    AND scopes <@ ARRAY['workflows:read', 'workflows:write', 'runs:read', 'runs:write',
                        'approvals:read', 'approvals:decide']::text[]
  ),
  created_by_user_id  text REFERENCES users (id),
  created_at          timestamptz NOT NULL DEFAULT now(),
  expires_at          timestamptz,
  revoked_at          timestamptz,
  -- Written at most once a minute per key, outside the request's transaction.
  last_used_at        timestamptz,
  CONSTRAINT api_keys_secret_key UNIQUE (secret_sha256),
  CONSTRAINT api_keys_expiry_after_create CHECK (expires_at IS NULL OR expires_at > created_at)
);
CREATE INDEX api_keys_workspace_created_idx ON api_keys (workspace_id, created_at DESC, id);
