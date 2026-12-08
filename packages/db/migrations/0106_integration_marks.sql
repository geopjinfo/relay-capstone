-- Up Migration
-- REQ-511 part two, D-1791. An imported integration's mark: an SVG an editor uploads, stored as
-- the api wrote it after its allowlist parse (never as sent), with an optional dark-theme file.
-- One row per integration, replaced whole on each upload; the hash names the stored bytes, so a
-- console URL carrying it changes when the mark does. A new table, so nothing waits on a lock
-- but the FK's share lock on integrations.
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

-- Integrations are never deleted, so the FK never blocks; only the api reads or writes marks.
GRANT SELECT, INSERT, UPDATE, DELETE ON integration_marks TO relay_api;

-- Held to the api's workspace like every tenant table (REQ-219).
ALTER TABLE integration_marks ENABLE ROW LEVEL SECURITY;
CREATE POLICY integration_marks_api ON integration_marks FOR ALL TO relay_api
  USING (true) WITH CHECK (true);
CREATE POLICY integration_marks_api_workspace ON integration_marks AS RESTRICTIVE
  FOR ALL TO relay_api
  USING (workspace_id = current_setting('relay.workspace_id', true))
  WITH CHECK (workspace_id = current_setting('relay.workspace_id', true));
