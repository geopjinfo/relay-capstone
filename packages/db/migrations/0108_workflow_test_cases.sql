-- Up Migration
-- Saved workflow test cases (REQ-337, D-1655): each row is one `relay/tests/<workflowId>/<name>.json`
-- file, a simulate request's fixtures plus an optional expect. Nothing that runs reads them:
-- the simulator plays a case, and a real run never sees one.
SET lock_timeout = '5s';

CREATE TABLE workflow_test_cases (
  workspace_id text NOT NULL REFERENCES workspaces (id),
  workflow_id  text NOT NULL,
  name         text NOT NULL CHECK (name ~ '^[A-Za-z0-9_-]{1,100}$'),
  body         jsonb NOT NULL CHECK (jsonb_typeof(body) = 'object'),
  revision     integer NOT NULL DEFAULT 1 CHECK (revision >= 1),
  updated_by   text,
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (workspace_id, workflow_id, name),
  CONSTRAINT workflow_test_cases_workflow_fkey FOREIGN KEY (workflow_id, workspace_id)
    REFERENCES workflows (id, workspace_id) ON DELETE CASCADE
);

GRANT SELECT, INSERT, UPDATE, DELETE ON workflow_test_cases TO relay_api;

ALTER TABLE workflow_test_cases ENABLE ROW LEVEL SECURITY;
CREATE POLICY workflow_test_cases_api ON workflow_test_cases FOR ALL TO relay_api
  USING (true) WITH CHECK (true);
CREATE POLICY workflow_test_cases_api_workspace ON workflow_test_cases AS RESTRICTIVE
  FOR ALL TO relay_api
  USING (workspace_id = current_setting('relay.workspace_id', true))
  WITH CHECK (workspace_id = current_setting('relay.workspace_id', true));

