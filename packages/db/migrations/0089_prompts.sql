-- Up Migration
-- Prompt registry (REQ-282, D-1613). A workspace's prompts, versioned by name and addressed by the
-- sha256 of their text. Rows are never changed or removed: a new text is a new version, and an ai
-- or agent node names one by hash. Publish copies the text into the frozen version, so workers
-- never read this table.
SET lock_timeout = '5s';

CREATE TABLE prompts (
  workspace_id text NOT NULL,
  name         text NOT NULL CHECK (name ~ '^[a-z0-9][a-z0-9_.-]{0,63}$'),
  version      integer NOT NULL CHECK (version >= 1),
  hash         text NOT NULL CHECK (hash ~ '^[0-9a-f]{64}$'),
  -- 32 KiB of text: well past any real prompt, small enough to copy into every version that uses it.
  body         text NOT NULL CHECK (octet_length(body) BETWEEN 1 AND 32768),
  created_by   text NOT NULL CHECK (char_length(created_by) <= 200),
  created_at   timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (workspace_id, name, version)
);
-- Publish looks prompts up by hash; one text saved under two names shares a hash, which is fine.
CREATE INDEX prompts_hash ON prompts (workspace_id, hash);

-- Append-only, like retry policies (0076).
GRANT SELECT, INSERT ON prompts TO relay_api;

ALTER TABLE prompts ENABLE ROW LEVEL SECURITY;
CREATE POLICY prompts_api ON prompts FOR ALL TO relay_api USING (true) WITH CHECK (true);
CREATE POLICY prompts_api_workspace ON prompts AS RESTRICTIVE
  FOR ALL TO relay_api
  USING (workspace_id = current_setting('relay.workspace_id', true))
  WITH CHECK (workspace_id = current_setting('relay.workspace_id', true));
