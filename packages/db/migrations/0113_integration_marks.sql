-- Up Migration
-- REQ-511 part two, D-1791. An imported integration's mark: an SVG an editor uploads, stored as
-- the api wrote it after its allowlist parse (never as sent), with an optional dark-theme file.
-- One row per integration, replaced whole on each upload; the hash names the stored bytes, so a
-- console URL carrying it changes when the mark does. Adding the FK takes SHARE ROW EXCLUSIVE on
-- integrations until the migration commits: it waits at most lock_timeout for an import's
-- write in flight, and holds further integration writes back meanwhile.
SET lock_timeout = '5s';

CREATE TABLE integration_marks (
  workspace_id text NOT NULL,
  name         text NOT NULL,
  light        text NOT NULL CHECK (octet_length(light) BETWEEN 1 AND 32768),
  dark         text CHECK (dark IS NULL OR octet_length(dark) BETWEEN 1 AND 32768),
  sha256       text NOT NULL CHECK (sha256 ~ '^[0-9a-f]{64}$'),
  updated_at   timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT integration_marks_pkey PRIMARY KEY (workspace_id, name),
  CONSTRAINT integration_marks_integration_fkey FOREIGN KEY (workspace_id, name)
    REFERENCES integrations (workspace_id, name)
);

-- Only the api reads or writes marks, and an upload rewrites the files and hash, never the key.
-- Integrations are never deleted (the api has no DELETE on them). A mark insert's FOR KEY SHARE
-- on the integration row waits behind an import holding it FOR UPDATE; both take the
-- integration first, so the two can't deadlock.
GRANT SELECT, INSERT, DELETE ON integration_marks TO relay_api;
GRANT UPDATE (light, dark, sha256, updated_at) ON integration_marks TO relay_api;

-- Held to the api's workspace like every tenant table (REQ-219).
ALTER TABLE integration_marks ENABLE ROW LEVEL SECURITY;
CREATE POLICY integration_marks_api ON integration_marks FOR ALL TO relay_api
  USING (true) WITH CHECK (true);
CREATE POLICY integration_marks_api_workspace ON integration_marks AS RESTRICTIVE
  FOR ALL TO relay_api
  USING (workspace_id = current_setting('relay.workspace_id', true))
  WITH CHECK (workspace_id = current_setting('relay.workspace_id', true));
