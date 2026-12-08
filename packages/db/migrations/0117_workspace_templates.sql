-- Up Migration
-- Workspace templates (REQ-345, D-1802). A member saves a workflow as a template only their
-- workspace sees. The manifest holds no secret value and no real sample data: the api strips and
-- anonymises before showing a preview, and stores only the manifest whose hash the member
-- confirmed. The source workflow is a plain id, so deleting or erasing it never needs this row.
SET lock_timeout = '5s';

CREATE TABLE workspace_templates (
  workspace_id       text NOT NULL REFERENCES workspaces (id),
  id                 text NOT NULL CHECK (id ~ '^[a-z0-9]+(?:[-_][a-z0-9]+)*$' AND char_length(id) <= 64),
  name               text NOT NULL CHECK (char_length(name) BETWEEN 1 AND 200),
  manifest           jsonb NOT NULL CHECK (jsonb_typeof(manifest) = 'object'),
  manifest_sha256    text NOT NULL CHECK (manifest_sha256 ~ '^[0-9a-f]{64}$'),
  source_workflow_id text NOT NULL CHECK (char_length(source_workflow_id) BETWEEN 1 AND 255),
  created_by         text CHECK (char_length(created_by) BETWEEN 1 AND 200),
  created_at         timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (workspace_id, id)
  -- No size CHECK: the api is the only writer and caps the manifest's JSON at 256 KiB before
  -- insert; jsonb's text form can be far longer than that JSON (numbers are written out), so a
  -- database bound would refuse manifests the api accepted.
);

-- Saved once and never edited; a new version is a new id. Deleting one is a member's choice.
GRANT SELECT, INSERT, DELETE ON workspace_templates TO relay_api;

ALTER TABLE workspace_templates ENABLE ROW LEVEL SECURITY;
CREATE POLICY workspace_templates_api ON workspace_templates FOR ALL TO relay_api
  USING (true) WITH CHECK (true);
CREATE POLICY workspace_templates_api_workspace ON workspace_templates AS RESTRICTIVE
  FOR ALL TO relay_api
  USING (workspace_id = current_setting('relay.workspace_id', true))
  WITH CHECK (workspace_id = current_setting('relay.workspace_id', true));
