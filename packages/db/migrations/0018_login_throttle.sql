-- Up Migration
-- Login lockout and rate limit (REQ-216, D-300). One row per account tried, keyed by the SHA-256
-- of the lowercased email, so an email nobody owns is counted exactly like a real one and a
-- lockout can't reveal which accounts exist. The raw email is never stored. UNLOGGED: a crash
-- empties the table, which only forgives some failed logins, and every write skips the WAL.
SET lock_timeout = '5s';

CREATE UNLOGGED TABLE login_throttle (
  account_sha256    bytea PRIMARY KEY CHECK (octet_length(account_sha256) = 32),
  -- A fixed window: attempts and failures count from here until the window's length passes.
  window_started_at timestamptz NOT NULL DEFAULT now(),
  attempts          integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  failures          integer NOT NULL DEFAULT 0 CHECK (failures >= 0),
  locked_until      timestamptz,
  updated_at        timestamptz NOT NULL DEFAULT now()
);
-- The sweep finds rows whose window and lock are long over.
CREATE INDEX login_throttle_updated_idx ON login_throttle (updated_at);

-- The api counts attempts and failures and sweeps stale rows. The worker and purge never see it.
GRANT SELECT, INSERT, UPDATE, DELETE ON login_throttle TO relay_api;
