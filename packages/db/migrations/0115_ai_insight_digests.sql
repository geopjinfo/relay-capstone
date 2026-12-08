-- Up Migration
-- Weekly AI spend digests (REQ-599 part two, D-1742). One row per workspace and UTC week, Monday
-- to Sunday, holding that week's insights as the api worked them out. The unique key makes the
-- api's hourly check idempotent, so several apis store and send each week's digest once. A digest
-- is never changed or deleted by the api.
SET lock_timeout = '5s';

CREATE TABLE ai_insight_digests (
  id            text PRIMARY KEY CHECK (id ~ '^aid_[0-9a-f]{32}$'),
  -- A delivery's event id is `0-<seq>`: digits, as webhook_deliveries wants, and apart from run
  -- events (`<xact id>-<id>`, xact ids start at 3), approval notices (`1-`) and spend flags (`2-`).
  seq           bigint GENERATED ALWAYS AS IDENTITY UNIQUE,
  workspace_id  text NOT NULL,
  -- The week's Monday, and its Sunday, included.
  week_from     date NOT NULL CHECK (extract(isodow FROM week_from) = 1),
  week_to       date NOT NULL,
  -- The insights as GET /ai/insights answers them for that week; read back through its schema.
  insights      jsonb NOT NULL CHECK (jsonb_typeof(insights) = 'object'),
  created_at    timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT ai_insight_digests_week CHECK (week_to = week_from + 6),
  CONSTRAINT ai_insight_digests_once UNIQUE (workspace_id, week_from)
);

-- The api only stores and reads digests; the unique key's index serves the newest-first list.
GRANT SELECT, INSERT ON ai_insight_digests TO relay_api;
ALTER TABLE ai_insight_digests ENABLE ROW LEVEL SECURITY;
CREATE POLICY ai_insight_digests_api ON ai_insight_digests FOR ALL TO relay_api
  USING (true) WITH CHECK (true);
CREATE POLICY ai_insight_digests_api_workspace ON ai_insight_digests AS RESTRICTIVE
  FOR ALL TO relay_api
  USING (workspace_id = current_setting('relay.workspace_id', true))
  WITH CHECK (workspace_id = current_setting('relay.workspace_id', true));
