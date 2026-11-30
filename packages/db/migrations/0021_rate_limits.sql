-- Up Migration
-- Request rate limits (REQ-260, D-302). One row per bucket: a scope (`hook_ip`, `hook_workflow`
-- or `api_key`) and the SHA-256 of `scope:id`, so a client address is never stored as typed. A
-- fixed window: hits count from window_started_at until the window's length passes, then the
-- next hit starts a new window. UNLOGGED, like login_throttle: a crash empties it, which only
-- forgives some requests, and the write every limited request makes skips the WAL.
SET lock_timeout = '5s';

CREATE UNLOGGED TABLE rate_limit_buckets (
  bucket_sha256     bytea PRIMARY KEY CHECK (octet_length(bucket_sha256) = 32),
  scope             text NOT NULL CHECK (scope IN ('hook_ip', 'hook_workflow', 'api_key')),
  window_started_at timestamptz NOT NULL DEFAULT now(),
  hits              integer NOT NULL DEFAULT 0 CHECK (hits >= 0),
  updated_at        timestamptz NOT NULL DEFAULT now()
);
-- The sweep finds buckets whose window is long over.
CREATE INDEX rate_limit_buckets_updated_idx ON rate_limit_buckets (updated_at);

-- Only the api counts requests and sweeps. The worker and purge never see it.
GRANT SELECT, INSERT, UPDATE, DELETE ON rate_limit_buckets TO relay_api;
