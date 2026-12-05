-- Up Migration
-- Org-level runtime settings (REQ-450, D-1080). A workspace inherits these unless the setting
-- lets it override; the version is the optimistic write token, as in workspace_settings.
SET lock_timeout = '5s';

CREATE TABLE org_settings (
  org_id      text NOT NULL REFERENCES organizations (id),
  key         text NOT NULL,
  value       jsonb NOT NULL,
  version     integer NOT NULL CHECK (version >= 1),
  changed_by  text NOT NULL,
  changed_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, key)
);

-- A cleared value is stored as JSON null, so the row and its version stay; nothing is deleted.
GRANT SELECT, INSERT, UPDATE ON org_settings TO relay_api;

-- The api sees only the org that owns its transaction's workspace.
ALTER TABLE org_settings ENABLE ROW LEVEL SECURITY;
CREATE POLICY org_settings_api ON org_settings FOR ALL TO relay_api USING (true) WITH CHECK (true);
CREATE POLICY org_settings_api_workspace ON org_settings AS RESTRICTIVE FOR ALL TO relay_api
  USING (org_id IN (SELECT org_id FROM workspaces WHERE id = current_setting('relay.workspace_id', true)))
  WITH CHECK (org_id IN (SELECT org_id FROM workspaces WHERE id = current_setting('relay.workspace_id', true)));
