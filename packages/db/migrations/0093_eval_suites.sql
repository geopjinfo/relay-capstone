-- Up Migration
-- Eval suites (REQ-283 part one, D-1671). Each save of a suite is a new version: a prompt, an
-- output schema, a model and its labelled cases. Versions are append-only, so a result recorded
-- against a version (part two) always reads the cases it ran.
SET lock_timeout = '5s';

CREATE TABLE eval_suites (
  workspace_id  text NOT NULL REFERENCES workspaces (id),
  name          text NOT NULL CHECK (name ~ '^[a-z0-9][a-z0-9_.-]{0,63}$'),
  version       integer NOT NULL CHECK (version BETWEEN 1 AND 1000),
  prompt        text NOT NULL CHECK (octet_length(prompt) BETWEEN 1 AND 32768),
  -- The api checks the 16 KiB cap on the request's bytes; this one is looser, since jsonb's
  -- text form is spaced differently.
  output_schema jsonb NOT NULL
    CHECK (jsonb_typeof(output_schema) = 'object' AND octet_length(output_schema::text) <= 65536),
  -- NULL runs on the worker's default model.
  model         text CHECK (char_length(model) BETWEEN 1 AND 200),
  cases         jsonb NOT NULL
    CHECK (jsonb_typeof(cases) = 'array' AND jsonb_array_length(cases) BETWEEN 1 AND 200),
  case_count    integer GENERATED ALWAYS AS (jsonb_array_length(cases)) STORED,
  -- The user or key id; NULL for the demo token.
  created_by    text CHECK (char_length(created_by) BETWEEN 1 AND 200),
  created_at    timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (workspace_id, name, version)
);

-- A change is a new row; nothing edits or deletes a version.
GRANT SELECT, INSERT ON eval_suites TO relay_api;

ALTER TABLE eval_suites ENABLE ROW LEVEL SECURITY;
CREATE POLICY eval_suites_api ON eval_suites FOR ALL TO relay_api
  USING (true) WITH CHECK (true);
CREATE POLICY eval_suites_api_workspace ON eval_suites AS RESTRICTIVE
  FOR ALL TO relay_api
  USING (workspace_id = current_setting('relay.workspace_id', true))
  WITH CHECK (workspace_id = current_setting('relay.workspace_id', true));
