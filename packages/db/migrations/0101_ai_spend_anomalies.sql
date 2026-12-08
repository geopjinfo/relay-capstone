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

-- Each workspace's AI spend rolled up per UTC day and workflow or model (D-1611). The sweep rolls a
-- day up once, after it ends, from that day's ledger rows alone, and judges from these rows, so it
-- never re-reads 28 days of the ledger. Ledger rows are booked at commit time, so a day that has
-- ended takes no new rows. Rows older than the window are deleted as new days are rolled up.
CREATE TABLE ai_spend_daily (
  workspace_id    text NOT NULL,
  day             date NOT NULL,
  subject_kind    text NOT NULL CHECK (subject_kind IN ('workflow', 'model')),
  subject         text NOT NULL CHECK (char_length(subject) BETWEEN 1 AND 512),
  cost_micros     bigint NOT NULL CHECK (cost_micros >= 0),
  runs            integer NOT NULL CHECK (runs >= 1),
  calls           integer NOT NULL CHECK (calls >= runs),
  tokens          bigint NOT NULL CHECK (tokens >= 0),
  later_calls     integer NOT NULL CHECK (later_calls >= 0),
  fallback_calls  integer NOT NULL CHECK (fallback_calls >= 0),
  newest_price_id bigint,
  top_model       text NOT NULL CHECK (char_length(top_model) BETWEEN 1 AND 200),
  PRIMARY KEY (workspace_id, subject_kind, subject, day)
);
-- The judged day's candidates are read by day.
CREATE INDEX ai_spend_daily_day_idx ON ai_spend_daily (workspace_id, day);
GRANT SELECT, INSERT, DELETE ON ai_spend_daily TO relay_api;
ALTER TABLE ai_spend_daily ENABLE ROW LEVEL SECURITY;
CREATE POLICY ai_spend_daily_api ON ai_spend_daily FOR ALL TO relay_api
  USING (true) WITH CHECK (true);
CREATE POLICY ai_spend_daily_api_workspace ON ai_spend_daily AS RESTRICTIVE
  FOR ALL TO relay_api
  USING (workspace_id = current_setting('relay.workspace_id', true))
  WITH CHECK (workspace_id = current_setting('relay.workspace_id', true));

-- One row per workspace and UTC day once it is rolled up; judged_at and flags are set once a
-- sweep has judged it, so the hourly passes after the first do nothing (D-1611).
CREATE TABLE ai_spend_anomaly_days (
  workspace_id text NOT NULL,
  day          date NOT NULL,
  rolled_at    timestamptz NOT NULL DEFAULT now(),
  judged_at    timestamptz,
  flags        integer CHECK (flags >= 0),
  PRIMARY KEY (workspace_id, day),
  CONSTRAINT ai_spend_anomaly_days_judged_shape CHECK ((judged_at IS NULL) = (flags IS NULL))
);
GRANT SELECT, INSERT ON ai_spend_anomaly_days TO relay_api;
GRANT UPDATE (judged_at, flags) ON ai_spend_anomaly_days TO relay_api;
ALTER TABLE ai_spend_anomaly_days ENABLE ROW LEVEL SECURITY;
CREATE POLICY ai_spend_anomaly_days_api ON ai_spend_anomaly_days FOR ALL TO relay_api
  USING (true) WITH CHECK (true);
CREATE POLICY ai_spend_anomaly_days_api_workspace ON ai_spend_anomaly_days AS RESTRICTIVE
  FOR ALL TO relay_api
  USING (workspace_id = current_setting('relay.workspace_id', true))
  WITH CHECK (workspace_id = current_setting('relay.workspace_id', true));
