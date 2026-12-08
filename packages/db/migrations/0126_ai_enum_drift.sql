-- Up Migration
-- AI enum spread drift (#778, D-1930). The daily rollup counts, per ai node and top-level output
-- field the run's own definition declares an enum for, how many succeeded steps answered each
-- declared value; the sweep flags a value whose share of the day jumped well above its week.
SET lock_timeout = '5s';

CREATE TABLE ai_enum_daily (
  workspace_id text NOT NULL,
  day          date NOT NULL,
  workflow_id  text NOT NULL CHECK (workflow_id <> ''),
  node_id      text NOT NULL CHECK (node_id <> ''),
  field        text NOT NULL CHECK (field <> ''),
  -- The declared value as JSON text, so "1" and 1 stay apart; longer values aren't counted.
  value        text NOT NULL CHECK (char_length(value) BETWEEN 1 AND 200),
  count        integer NOT NULL CHECK (count >= 1),
  PRIMARY KEY (workspace_id, day, workflow_id, node_id, field, value)
);
GRANT SELECT, INSERT, DELETE ON ai_enum_daily TO relay_api;
ALTER TABLE ai_enum_daily ENABLE ROW LEVEL SECURITY;
CREATE POLICY ai_enum_daily_api ON ai_enum_daily FOR ALL TO relay_api
  USING (true) WITH CHECK (true);
CREATE POLICY ai_enum_daily_api_workspace ON ai_enum_daily AS RESTRICTIVE
  FOR ALL TO relay_api
  USING (workspace_id = current_setting('relay.workspace_id', true))
  WITH CHECK (workspace_id = current_setting('relay.workspace_id', true));
CREATE POLICY ai_enum_daily_api_delete_expired ON ai_enum_daily AS RESTRICTIVE
  FOR DELETE TO relay_api
  USING (day < (now() AT TIME ZONE 'UTC')::date - 14);

-- One row per workspace and UTC day once its enum answers are rolled up: their own mark, apart
-- from ai_health_daily_days, so days already rolled before this table existed still get counted.
CREATE TABLE ai_enum_daily_days (
  workspace_id text NOT NULL,
  day          date NOT NULL,
  rolled_at    timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (workspace_id, day)
);
GRANT SELECT, INSERT ON ai_enum_daily_days TO relay_api;
ALTER TABLE ai_enum_daily_days ENABLE ROW LEVEL SECURITY;
CREATE POLICY ai_enum_daily_days_api ON ai_enum_daily_days FOR ALL TO relay_api
  USING (true) WITH CHECK (true);
CREATE POLICY ai_enum_daily_days_api_workspace ON ai_enum_daily_days AS RESTRICTIVE
  FOR ALL TO relay_api
  USING (workspace_id = current_setting('relay.workspace_id', true))
  WITH CHECK (workspace_id = current_setting('relay.workspace_id', true));

-- One row per enum value flag; the key makes several apis sweeping one day record it once.
CREATE TABLE ai_enum_drifts (
  id             text PRIMARY KEY CHECK (id ~ '^aed_[0-9a-f]{32}$'),
  -- A delivery's event id is `0-3` and this seq padded to 19 digits (D-1888's 0- kinds).
  seq            bigint GENERATED ALWAYS AS IDENTITY UNIQUE,
  workspace_id   text NOT NULL,
  workflow_id    text NOT NULL CHECK (workflow_id <> ''),
  node_id        text NOT NULL CHECK (node_id <> ''),
  day            date NOT NULL,
  field          text NOT NULL CHECK (field <> ''),
  value          text NOT NULL CHECK (char_length(value) BETWEEN 1 AND 200),
  count          integer NOT NULL CHECK (count >= 1),
  total          integer NOT NULL CHECK (total >= count),
  baseline_count integer NOT NULL CHECK (baseline_count >= 0),
  baseline_total integer NOT NULL CHECK (baseline_total >= 1 AND baseline_total >= baseline_count),
  created_at     timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT ai_enum_drifts_once UNIQUE (workspace_id, workflow_id, node_id, day, field, value)
);
GRANT SELECT, INSERT ON ai_enum_drifts TO relay_api;
ALTER TABLE ai_enum_drifts ENABLE ROW LEVEL SECURITY;
CREATE POLICY ai_enum_drifts_api ON ai_enum_drifts FOR ALL TO relay_api
  USING (true) WITH CHECK (true);
CREATE POLICY ai_enum_drifts_api_workspace ON ai_enum_drifts AS RESTRICTIVE
  FOR ALL TO relay_api
  USING (workspace_id = current_setting('relay.workspace_id', true))
  WITH CHECK (workspace_id = current_setting('relay.workspace_id', true));
