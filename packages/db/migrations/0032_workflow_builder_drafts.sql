-- Up Migration
-- The builder's autosave target (REQ-314, ADR-0004, D-534): a definition and its layout as the
-- editor last saved them. Nothing that runs reads it; only an explicit commit copies it into
-- workflows.definition, through the same update path as PUT /workflows/{id}.
SET lock_timeout = '5s';

CREATE TABLE workflow_builder_drafts (
  workspace_id    text NOT NULL REFERENCES workspaces (id),
  workflow_id     text NOT NULL,
  -- Half-built while the user edits, so only "an object"; commit runs the real checks.
  definition      jsonb NOT NULL CHECK (jsonb_typeof(definition) = 'object'),
  ui              jsonb NOT NULL CHECK (jsonb_typeof(ui) = 'object'),
  revision        bigint NOT NULL DEFAULT 1 CHECK (revision >= 1),
  -- sha256 of the canonical definition the draft started from; commit refuses if the stored
  -- definition differs by then. A hash, not updated_at, so a publish alone doesn't stale it.
  base_sha256     text NOT NULL CHECK (base_sha256 ~ '^[0-9a-f]{64}$'),
  updated_by      text,
  updated_at      timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (workspace_id, workflow_id),
  CONSTRAINT workflow_builder_drafts_workflow_fkey FOREIGN KEY (workflow_id, workspace_id)
    REFERENCES workflows (id, workspace_id) ON DELETE CASCADE
);

-- Commit and discard delete the row; the worker never reads it.
GRANT SELECT, INSERT, UPDATE, DELETE ON workflow_builder_drafts TO relay_api;

ALTER TABLE workflow_builder_drafts ENABLE ROW LEVEL SECURITY;
CREATE POLICY workflow_builder_drafts_api ON workflow_builder_drafts FOR ALL TO relay_api
  USING (true) WITH CHECK (true);
CREATE POLICY workflow_builder_drafts_api_workspace ON workflow_builder_drafts AS RESTRICTIVE
  FOR ALL TO relay_api
  USING (workspace_id = current_setting('relay.workspace_id', true))
  WITH CHECK (workspace_id = current_setting('relay.workspace_id', true));
