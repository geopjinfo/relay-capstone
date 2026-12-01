-- Up Migration
-- Builder metadata (REQ-313, ADR-0004, D-533): positions, step names, notes and the like, keyed
-- by node id, outside the pack definition so publish, the worker and run snapshots never see it.
-- version 0 is the editor's current copy; publish will freeze a copy per version (part two).
SET lock_timeout = '5s';

CREATE TABLE workflow_ui (
  workspace_id  text NOT NULL REFERENCES workspaces (id),
  workflow_id   text NOT NULL,
  version       integer NOT NULL DEFAULT 0 CHECK (version >= 0),
  ui            jsonb NOT NULL CHECK (jsonb_typeof(ui) = 'object'),
  -- Bumped on every write; the editor sends it back as If-Match so a stale tab can't overwrite.
  revision      bigint NOT NULL DEFAULT 1 CHECK (revision >= 1),
  -- The user or key that wrote it last; text like audit actors, never a credential.
  updated_by    text,
  updated_at    timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (workspace_id, workflow_id, version),
  CONSTRAINT workflow_ui_workflow_fkey FOREIGN KEY (workflow_id, workspace_id)
    REFERENCES workflows (id, workspace_id) ON DELETE CASCADE
);

-- The api writes; the worker never reads it.
GRANT SELECT, INSERT, UPDATE ON workflow_ui TO relay_api;

ALTER TABLE workflow_ui ENABLE ROW LEVEL SECURITY;
CREATE POLICY workflow_ui_api ON workflow_ui FOR ALL TO relay_api USING (true) WITH CHECK (true);
CREATE POLICY workflow_ui_api_workspace ON workflow_ui AS RESTRICTIVE FOR ALL TO relay_api
  USING (workspace_id = current_setting('relay.workspace_id', true))
  WITH CHECK (workspace_id = current_setting('relay.workspace_id', true));
