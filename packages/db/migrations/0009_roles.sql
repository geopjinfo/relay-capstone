-- Up Migration
-- Roles and per-workflow grants (REQ-213, D-291). A person acts in a workspace only through a
-- membership, which holds one role: owner, admin, editor, approver or viewer, each with every
-- right of the next. A grant raises one member to editor or approver on one workflow; it never
-- lowers a role, and it can't outlive the membership or the workflow it names. The api reads
-- both on every signed-in request, so a change takes effect on the next one; only the owner
-- (the operator's `user-access` tool) writes them, until invites and role changes (REQ-435).
SET lock_timeout = '5s';

CREATE TABLE workspace_memberships (
  workspace_id  text NOT NULL REFERENCES workspaces (id),
  user_id       text NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  role          text NOT NULL CHECK (role IN ('owner', 'admin', 'editor', 'approver', 'viewer')),
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (workspace_id, user_id)
);
CREATE INDEX workspace_memberships_user_idx ON workspace_memberships (user_id);

CREATE TABLE workflow_grants (
  workspace_id  text NOT NULL,
  workflow_id   text NOT NULL,
  user_id       text NOT NULL,
  role          text NOT NULL CHECK (role IN ('editor', 'approver')),
  created_at    timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (workspace_id, user_id, workflow_id),
  -- Both keys carry the workspace, so a grant can't name another workspace's workflow, and
  -- removing the membership removes the member's grants with it.
  CONSTRAINT workflow_grants_workflow_fk FOREIGN KEY (workflow_id, workspace_id)
    REFERENCES workflows (id, workspace_id) ON DELETE CASCADE,
  CONSTRAINT workflow_grants_member_fk FOREIGN KEY (workspace_id, user_id)
    REFERENCES workspace_memberships (workspace_id, user_id) ON DELETE CASCADE
);
CREATE INDEX workflow_grants_workflow_idx ON workflow_grants (workflow_id);

-- Tenant tables, so the same row-level security as 0006 (REQ-219): the api sees only the
-- workspace its transaction set. It only reads them.
ALTER TABLE workspace_memberships ENABLE ROW LEVEL SECURITY;
CREATE POLICY workspace_memberships_api ON workspace_memberships FOR ALL TO relay_api
  USING (true) WITH CHECK (true);
CREATE POLICY workspace_memberships_api_workspace ON workspace_memberships AS RESTRICTIVE
  FOR ALL TO relay_api
  USING (workspace_id = current_setting('relay.workspace_id', true))
  WITH CHECK (workspace_id = current_setting('relay.workspace_id', true));

ALTER TABLE workflow_grants ENABLE ROW LEVEL SECURITY;
CREATE POLICY workflow_grants_api ON workflow_grants FOR ALL TO relay_api
  USING (true) WITH CHECK (true);
CREATE POLICY workflow_grants_api_workspace ON workflow_grants AS RESTRICTIVE
  FOR ALL TO relay_api
  USING (workspace_id = current_setting('relay.workspace_id', true))
  WITH CHECK (workspace_id = current_setting('relay.workspace_id', true));

GRANT SELECT ON workspace_memberships TO relay_api;
GRANT SELECT ON workflow_grants TO relay_api;
