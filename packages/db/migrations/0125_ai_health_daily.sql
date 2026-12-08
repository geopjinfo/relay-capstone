-- Up Migration
-- A daily rollup of each ai node's ended steps (#778, D-1886), so the drift sweep reads one day
-- of runs and steps per pass instead of eight. One row per workspace, UTC day (of the run's
-- created_at), workflow and node; the sweep writes a day once and later passes add nothing.
SET lock_timeout = '5s';

CREATE TABLE ai_health_daily (
  workspace_id text NOT NULL,
  day          date NOT NULL,
  workflow_id  text NOT NULL CHECK (workflow_id <> ''),
  -- No length cap, as in ai_health_drifts: one long node id must not block a day's rollup.
  node_id      text NOT NULL CHECK (node_id <> ''),
  steps        integer NOT NULL CHECK (steps >= 1),
  troubled     integer NOT NULL CHECK (troubled BETWEEN 0 AND steps),
  PRIMARY KEY (workspace_id, day, workflow_id, node_id)
);
GRANT SELECT, INSERT, DELETE ON ai_health_daily TO relay_api;
ALTER TABLE ai_health_daily ENABLE ROW LEVEL SECURITY;
CREATE POLICY ai_health_daily_api ON ai_health_daily FOR ALL TO relay_api
  USING (true) WITH CHECK (true);
CREATE POLICY ai_health_daily_api_workspace ON ai_health_daily AS RESTRICTIVE
  FOR ALL TO relay_api
  USING (workspace_id = current_setting('relay.workspace_id', true))
  WITH CHECK (workspace_id = current_setting('relay.workspace_id', true));
-- The sweep drops days past its 14-day keep; nothing can delete one it still reads.
CREATE POLICY ai_health_daily_api_delete_expired ON ai_health_daily AS RESTRICTIVE
  FOR DELETE TO relay_api
  USING (day < (now() AT TIME ZONE 'UTC')::date - 14);

-- One row per workspace and UTC day once it is rolled up, so a day with no ai steps isn't read
-- again and a day is never rolled twice.
CREATE TABLE ai_health_daily_days (
  workspace_id text NOT NULL,
  day          date NOT NULL,
  rolled_at    timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (workspace_id, day)
);
GRANT SELECT, INSERT ON ai_health_daily_days TO relay_api;
ALTER TABLE ai_health_daily_days ENABLE ROW LEVEL SECURITY;
CREATE POLICY ai_health_daily_days_api ON ai_health_daily_days FOR ALL TO relay_api
  USING (true) WITH CHECK (true);
CREATE POLICY ai_health_daily_days_api_workspace ON ai_health_daily_days AS RESTRICTIVE
  FOR ALL TO relay_api
  USING (workspace_id = current_setting('relay.workspace_id', true))
  WITH CHECK (workspace_id = current_setting('relay.workspace_id', true));
