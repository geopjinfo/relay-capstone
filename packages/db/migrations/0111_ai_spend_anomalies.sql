-- Up Migration
-- AI spend anomaly flags (REQ-598 part one, D-1611). One row per flag the api's daily sweep
-- raises: a workflow's or model's spend, or cost per run, on one UTC day that sat far above its
-- trailing 28-day median. The unique key makes the sweep idempotent, so several apis sweeping
-- the same day record and notify each flag once. Acknowledging a flag is the only change a row
-- ever takes.
SET lock_timeout = '5s';

CREATE TABLE ai_spend_anomalies (
  id               text PRIMARY KEY CHECK (id ~ '^san_[0-9a-f]{32}$'),
  -- A delivery's event id is `2-<seq>`: digits, as webhook_deliveries wants, and apart from run
  -- events (`<xact id>-<id>`, xact ids start at 3) and approval notices (`1-<id>`).
  seq              bigint GENERATED ALWAYS AS IDENTITY UNIQUE,
  workspace_id     text NOT NULL,
  subject_kind     text NOT NULL CHECK (subject_kind IN ('workflow', 'model')),
  subject          text NOT NULL CHECK (char_length(subject) BETWEEN 1 AND 512),
  day              date NOT NULL,
  metric           text NOT NULL CHECK (metric IN ('daily_spend', 'cost_per_run')),
  value_micros     bigint NOT NULL CHECK (value_micros >= 0),
  median_micros    bigint NOT NULL CHECK (median_micros >= 0),
  -- The robust z-score, capped so a flat history (no spread at all) still stores a number.
  score            numeric(8, 2) NOT NULL CHECK (score > 0),
  driver           text NOT NULL CHECK (driver IN
                     ('more_runs', 'repair_calls', 'more_tokens_per_call', 'pricier_model',
                      'price_change', 'unclear')),
  -- Each driver's ratio of the day to its trailing median, for the reader to weigh.
  factors          jsonb NOT NULL CHECK (jsonb_typeof(factors) = 'object'),
  created_at       timestamptz NOT NULL DEFAULT now(),
  acknowledged_at  timestamptz,
  acknowledged_by  text CHECK (char_length(acknowledged_by) <= 200),
  CONSTRAINT ai_spend_anomalies_once UNIQUE (workspace_id, subject_kind, subject, day, metric),
  CONSTRAINT ai_spend_anomalies_ack_shape
    CHECK ((acknowledged_at IS NULL) = (acknowledged_by IS NULL))
);

-- The usage page and overview read the newest flags, open ones first.
CREATE INDEX ai_spend_anomalies_workspace_day_idx ON ai_spend_anomalies (workspace_id, day DESC);

-- The api's sweep records flags and members acknowledge them; nothing else changes or deletes one.
GRANT SELECT, INSERT ON ai_spend_anomalies TO relay_api;
GRANT UPDATE (acknowledged_at, acknowledged_by) ON ai_spend_anomalies TO relay_api;
ALTER TABLE ai_spend_anomalies ENABLE ROW LEVEL SECURITY;
CREATE POLICY ai_spend_anomalies_api ON ai_spend_anomalies FOR ALL TO relay_api
  USING (true) WITH CHECK (true);
CREATE POLICY ai_spend_anomalies_api_workspace ON ai_spend_anomalies AS RESTRICTIVE
  FOR ALL TO relay_api
  USING (workspace_id = current_setting('relay.workspace_id', true))
  WITH CHECK (workspace_id = current_setting('relay.workspace_id', true));
