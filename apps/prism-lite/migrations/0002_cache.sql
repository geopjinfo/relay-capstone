-- Up Migration
-- The exact-match cache (REQ-280, D-593). An entry belongs to the virtual key that paid for it,
-- and the request log says which calls it answered.
SET lock_timeout = '5s';

CREATE TABLE prism.cache (
  -- SHA-256 hex over the key id, alias, max_tokens and the canonical request body.
  entry_hash text PRIMARY KEY CHECK (entry_hash ~ '^[0-9a-f]{64}$'),
  key_id text NOT NULL REFERENCES prism.keys (id),
  provider text NOT NULL,
  model text NOT NULL,
  body jsonb NOT NULL,
  prompt_tokens integer CHECK (prompt_tokens >= 0),
  completion_tokens integer CHECK (completion_tokens >= 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL
);

-- The purge's scan: oldest expiry first.
CREATE INDEX cache_expiry ON prism.cache (expires_at);

-- A constant default, so this is a catalog-only change on Postgres 11 and later.
ALTER TABLE prism.requests ADD COLUMN cache_hit boolean NOT NULL DEFAULT false;
