-- Up Migration
-- REQ-419 part three. Prompt and answer text is stored only while capture is on, apart from the
-- request log, and leaves on its own retention or once its log row is gone. No foreign key: adding
-- one locks prism.requests against the live log inserts, so the capture purge removes orphans.
SET lock_timeout = '5s';

-- One row: the gateway serves the default workspace (REQ-596). Off until an admin turns it on.
CREATE TABLE prism.capture_settings (
  singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
  enabled boolean NOT NULL DEFAULT false,
  retention_days integer NOT NULL DEFAULT 7 CHECK (retention_days BETWEEN 1 AND 90),
  updated_at timestamptz NOT NULL DEFAULT now()
);
INSERT INTO prism.capture_settings DEFAULT VALUES;

CREATE TABLE prism.request_bodies (
  request_id text PRIMARY KEY,
  -- The chat messages as sent, with `{"$secret": ...}` references masked.
  messages jsonb NOT NULL CHECK (jsonb_typeof(messages) = 'array'),
  -- The answer text; null when no upstream answered.
  answer text,
  created_at timestamptz NOT NULL DEFAULT now()
);

-- The capture purge's scan: oldest first.
CREATE INDEX request_bodies_created ON prism.request_bodies (created_at, request_id);

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'prism_gateway') THEN
    GRANT SELECT, UPDATE ON prism.capture_settings TO prism_gateway;
    GRANT SELECT, INSERT, DELETE ON prism.request_bodies TO prism_gateway;
  ELSE
    RAISE WARNING 'prism_gateway role is absent; grant it capture access after it is provisioned';
  END IF;
END
$$;
