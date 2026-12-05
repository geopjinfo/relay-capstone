-- Up Migration
-- REQ-451 part three, D-1183. A project grant narrows one member's role inside a project and
-- every project below it: the member acts there as at most the grant's role. It never raises a
-- role (per-workflow grants do that) and is ignored for admins and owners, who could remove it.
-- Both keys carry the workspace, so a grant can't name another workspace's project, and it goes
-- with the project or the membership it names.
SET lock_timeout = '5s';

CREATE TABLE project_grants (
  workspace_id  text NOT NULL,
  project_id    text NOT NULL,
  user_id       text NOT NULL,
  role          text NOT NULL CHECK (role IN ('editor', 'approver', 'viewer')),
  created_by    text NOT NULL,
  created_at    timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (workspace_id, user_id, project_id),
  CONSTRAINT project_grants_project_fk FOREIGN KEY (project_id, workspace_id)
    REFERENCES projects (id, workspace_id) ON DELETE CASCADE,
  CONSTRAINT project_grants_member_fk FOREIGN KEY (workspace_id, user_id)
    REFERENCES workspace_memberships (workspace_id, user_id) ON DELETE CASCADE
);
CREATE INDEX project_grants_project_idx ON project_grants (workspace_id, project_id);

-- A tenant table, so the same row-level security as workflow_grants (REQ-219).
ALTER TABLE project_grants ENABLE ROW LEVEL SECURITY;
CREATE POLICY project_grants_api ON project_grants FOR ALL TO relay_api
  USING (true) WITH CHECK (true);
CREATE POLICY project_grants_api_workspace ON project_grants AS RESTRICTIVE
  FOR ALL TO relay_api
  USING (workspace_id = current_setting('relay.workspace_id', true))
  WITH CHECK (workspace_id = current_setting('relay.workspace_id', true));

GRANT SELECT, INSERT, DELETE ON project_grants TO relay_api;
GRANT UPDATE (role, created_by) ON project_grants TO relay_api;
