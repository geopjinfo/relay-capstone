-- Up Migration
-- AI step drift flags (REQ-376 part two, D-1812). One row per flag the api's daily sweep raises:
-- an ai node whose repaired-plus-schema-failed share of ended steps on one UTC day sat well above
-- its 7 days before. The unique key makes the sweep idempotent, so several apis sweeping the same
-- day record and notify each flag once. Nothing changes or deletes a row.
SET lock_timeout = '5s';

CREATE TABLE ai_health_drifts (
  id              text PRIMARY KEY CHECK (id ~ '^adr_[0-9a-f]{32}$'),
  -- A delivery's event id is `0-<seq>`: digits, as webhook_deliveries wants, and apart from run
  -- events (`<xact id>-<id>`, xact ids start at 3), approval notices (`1-`) and spend flags (`2-`).
  -- Test deliveries also start `0-` but carry a 19-digit number, which seq never reaches.
  seq             bigint GENERATED ALWAYS AS IDENTITY UNIQUE,
  workspace_id    text NOT NULL,
  workflow_id     text NOT NULL CHECK (workflow_id <> ''),
  -- No length cap: definitions don't cap node ids, and one long id must not block a day's flags.
  node_id         text NOT NULL CHECK (node_id <> ''),
  day             date NOT NULL,
  steps           integer NOT NULL CHECK (steps >= 1),
  troubled        integer NOT NULL CHECK (troubled BETWEEN 0 AND steps),
  baseline_steps  integer NOT NULL CHECK (baseline_steps >= 1),
  baseline_troubled integer NOT NULL CHECK (baseline_troubled BETWEEN 0 AND baseline_steps),
  created_at      timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT ai_health_drifts_once UNIQUE (workspace_id, workflow_id, node_id, day)
);

-- The workflow page reads one workflow's newest flags.
CREATE INDEX ai_health_drifts_workflow_day_idx ON ai_health_drifts (workspace_id, workflow_id, day DESC);

GRANT SELECT, INSERT ON ai_health_drifts TO relay_api;
ALTER TABLE ai_health_drifts ENABLE ROW LEVEL SECURITY;
CREATE POLICY ai_health_drifts_api ON ai_health_drifts FOR ALL TO relay_api
  USING (true) WITH CHECK (true);
CREATE POLICY ai_health_drifts_api_workspace ON ai_health_drifts AS RESTRICTIVE
  FOR ALL TO relay_api
  USING (workspace_id = current_setting('relay.workspace_id', true))
  WITH CHECK (workspace_id = current_setting('relay.workspace_id', true));

-- One row per workspace and UTC day once a sweep has judged it, so the hourly passes after the
-- first read nothing (D-1812).
CREATE TABLE ai_health_drift_days (
  workspace_id text NOT NULL,
  day          date NOT NULL,
  judged_at    timestamptz NOT NULL DEFAULT now(),
  flags        integer NOT NULL CHECK (flags >= 0),
  PRIMARY KEY (workspace_id, day)
);
GRANT SELECT, INSERT ON ai_health_drift_days TO relay_api;
ALTER TABLE ai_health_drift_days ENABLE ROW LEVEL SECURITY;
CREATE POLICY ai_health_drift_days_api ON ai_health_drift_days FOR ALL TO relay_api
  USING (true) WITH CHECK (true);
CREATE POLICY ai_health_drift_days_api_workspace ON ai_health_drift_days AS RESTRICTIVE
  FOR ALL TO relay_api
  USING (workspace_id = current_setting('relay.workspace_id', true))
  WITH CHECK (workspace_id = current_setting('relay.workspace_id', true));

