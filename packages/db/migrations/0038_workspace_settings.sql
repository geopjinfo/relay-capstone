-- Up Migration
-- Runtime settings (REQ-430, D-649). One current value per workspace and key; the version is
-- the optimistic write token and audit_events records the before/after history.
SET lock_timeout = '5s';

CREATE TABLE workspace_settings (
  workspace_id text NOT NULL REFERENCES workspaces (id),
  key          text NOT NULL,
  value        jsonb NOT NULL,
  version      integer NOT NULL CHECK (version >= 1),
  changed_by   text NOT NULL,
  changed_at   timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (workspace_id, key)
);

-- The API reads and changes settings. History is appended to audit_events.
GRANT SELECT, INSERT, UPDATE ON workspace_settings TO relay_api;

ALTER TABLE workspace_settings ENABLE ROW LEVEL SECURITY;
CREATE POLICY workspace_settings_api ON workspace_settings FOR ALL TO relay_api
  USING (true) WITH CHECK (true);
CREATE POLICY workspace_settings_api_workspace ON workspace_settings AS RESTRICTIVE
  FOR ALL TO relay_api
  USING (workspace_id = current_setting('relay.workspace_id', true))
  WITH CHECK (workspace_id = current_setting('relay.workspace_id', true));
