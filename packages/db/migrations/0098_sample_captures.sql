-- Up Migration
-- Sample capture sessions (REQ-336, D-1620). A builder user opens one and gets a single-use URL
-- for ten minutes; the first request to it becomes a trigger sample in workflow_samples and starts
-- no run. Only the SHA-256 of the URL's token is kept, so a database read can't replay it.
SET lock_timeout = '5s';

CREATE TABLE sample_captures (
  workspace_id text NOT NULL REFERENCES workspaces (id),
  workflow_id  text NOT NULL,
  id           text NOT NULL CHECK (id ~ '^cap_[0-9a-f]{24}$'),
  token_hash   bytea NOT NULL UNIQUE CHECK (octet_length(token_hash) = 32),
  name         text NOT NULL CHECK (length(name) BETWEEN 1 AND 120),
  created_by   text,
  created_at   timestamptz NOT NULL DEFAULT now(),
  expires_at   timestamptz NOT NULL,
  -- Set once, in the transaction that writes the sample, so a token is spent at most once.
  used_at      timestamptz,
  sample_id    text,
  PRIMARY KEY (workspace_id, workflow_id, id),
  CHECK (expires_at > created_at),
  CHECK ((used_at IS NULL) = (sample_id IS NULL)),
  CONSTRAINT sample_captures_workflow_fkey FOREIGN KEY (workflow_id, workspace_id)
    REFERENCES workflows (id, workspace_id) ON DELETE CASCADE
);
-- For the sweep of old sessions each new one does.
CREATE INDEX sample_captures_expires_idx ON sample_captures (workspace_id, workflow_id, expires_at);

GRANT SELECT, INSERT, DELETE ON sample_captures TO relay_api;
GRANT UPDATE (used_at, sample_id) ON sample_captures TO relay_api;

-- Held to the api's workspace like every tenant table (REQ-219).
ALTER TABLE sample_captures ENABLE ROW LEVEL SECURITY;
CREATE POLICY sample_captures_api ON sample_captures FOR ALL TO relay_api
  USING (true) WITH CHECK (true);
CREATE POLICY sample_captures_api_workspace ON sample_captures AS RESTRICTIVE
  FOR ALL TO relay_api
  USING (workspace_id = current_setting('relay.workspace_id', true))
  WITH CHECK (workspace_id = current_setting('relay.workspace_id', true));
