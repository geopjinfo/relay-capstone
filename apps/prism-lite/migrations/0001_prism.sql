-- Up Migration
-- Prism-lite's own schema, beside Relay's tables and untouched by Relay's migrations (D-235).
-- Forward-only, like Relay's. Money is integer micro-dollars in bigint everywhere (REQ-129).
SET lock_timeout = '5s';

CREATE SCHEMA IF NOT EXISTS prism;

CREATE TABLE prism.keys (
  id text PRIMARY KEY,
  -- SHA-256 of the virtual key, hex; the key itself is never stored (REQ-122).
  key_hash text NOT NULL UNIQUE CHECK (key_hash ~ '^[0-9a-f]{64}$'),
  enabled boolean NOT NULL DEFAULT true,
  allowed_models text[] NOT NULL CHECK (cardinality(allowed_models) > 0),
  rpm_limit integer NOT NULL CHECK (rpm_limit > 0),
  monthly_budget_micros bigint NOT NULL CHECK (monthly_budget_micros >= 0),
  created_at timestamptz NOT NULL DEFAULT now()
);

-- One row per key per calendar month (UTC); reserve and settle both work on it.
CREATE TABLE prism.usage (
  key_id text NOT NULL REFERENCES prism.keys (id),
  month date NOT NULL,
  spent_micros bigint NOT NULL DEFAULT 0 CHECK (spent_micros >= 0),
  reserved_micros bigint NOT NULL DEFAULT 0 CHECK (reserved_micros >= 0),
  PRIMARY KEY (key_id, month)
);

CREATE TABLE prism.reservations (
  id text PRIMARY KEY,
  key_id text NOT NULL REFERENCES prism.keys (id),
  month date NOT NULL,
  hold_micros bigint NOT NULL CHECK (hold_micros >= 0),
  status text NOT NULL CHECK (status IN ('held', 'settled', 'expired')),
  expires_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  settled_at timestamptz
);

-- The sweeper's scan: only held rows, oldest expiry first.
CREATE INDEX reservations_held_expiry ON prism.reservations (expires_at) WHERE status = 'held';

-- Admitted calls per key per minute (REQ-124).
CREATE TABLE prism.rate (
  key_id text NOT NULL REFERENCES prism.keys (id),
  minute timestamptz NOT NULL,
  count integer NOT NULL CHECK (count >= 0),
  PRIMARY KEY (key_id, minute)
);

-- One row per call that passes request validation (REQ-126). key_id is null when the key
-- didn't authenticate.
CREATE TABLE prism.requests (
  id text PRIMARY KEY,
  key_id text REFERENCES prism.keys (id),
  alias text,
  provider text,
  model text,
  status integer NOT NULL,
  error_code text,
  prompt_tokens integer,
  completion_tokens integer,
  cost_micros bigint NOT NULL DEFAULT 0 CHECK (cost_micros >= 0),
  fallback boolean NOT NULL DEFAULT false,
  latency_ms integer NOT NULL CHECK (latency_ms >= 0),
  idempotency_key text,
  trace_id text,
  otel_trace_id text,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX requests_key_created ON prism.requests (key_id, created_at);
