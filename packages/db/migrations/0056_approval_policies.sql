-- Up Migration
-- Approval policies and votes (REQ-287, D-1280). A policy is versioned per workflow and gate node;
-- a run follows the newest version created before the run was, so starting a run writes nothing
-- here. Votes are one row per person per gate; the api counts them under the job lock.
SET lock_timeout = '5s';

CREATE TABLE approval_policies (
  workspace_id       text NOT NULL,
  workflow_id        text NOT NULL,
  node_id            text NOT NULL CHECK (char_length(node_id) BETWEEN 1 AND 100),
  version            integer NOT NULL CHECK (version >= 1),
  required_approvals integer NOT NULL CHECK (required_approvals BETWEEN 1 AND 10),
  -- Empty means anyone the workflow's permissions already let decide.
  approver_user_ids  text[] NOT NULL DEFAULT '{}'
    CHECK (cardinality(approver_user_ids) <= 50),
  created_by         text NOT NULL,
  -- The write's own time, not its transaction's start, so a run inserted while the write was
  -- open can't later find itself under a version that didn't exist when it started.
  created_at         timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (workspace_id, workflow_id, node_id, version),
  FOREIGN KEY (workflow_id, workspace_id) REFERENCES workflows (id, workspace_id) ON DELETE CASCADE,
  -- Asking for more approvals than named approvers could never pass.
  CHECK (cardinality(approver_user_ids) = 0 OR required_approvals <= cardinality(approver_user_ids))
);

-- Versions are append-only: a change is a new row, so a run's pinned version never moves.
GRANT SELECT, INSERT ON approval_policies TO relay_api;

ALTER TABLE approval_policies ENABLE ROW LEVEL SECURITY;
CREATE POLICY approval_policies_api ON approval_policies FOR ALL TO relay_api
  USING (true) WITH CHECK (true);
CREATE POLICY approval_policies_api_workspace ON approval_policies AS RESTRICTIVE
  FOR ALL TO relay_api
  USING (workspace_id = current_setting('relay.workspace_id', true))
  WITH CHECK (workspace_id = current_setting('relay.workspace_id', true));

CREATE TABLE approval_votes (
  approval_id  text NOT NULL REFERENCES approvals (id) ON DELETE CASCADE,
  workspace_id text NOT NULL REFERENCES workspaces (id),
  -- No foreign key: like decided_by, a vote keeps naming its person after the user is deleted,
  -- and a deleted user's vote still counts, since it was cast while they could decide.
  user_id      text NOT NULL,
  role         text NOT NULL CHECK (role IN ('owner', 'admin', 'editor', 'approver', 'viewer')),
  comment      text CHECK (char_length(comment) BETWEEN 1 AND 1000),
  voted_at     timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (approval_id, user_id)
);

-- A vote is never changed or withdrawn; purge removes votes with their approval by cascade.
GRANT SELECT, INSERT ON approval_votes TO relay_api;

ALTER TABLE approval_votes ENABLE ROW LEVEL SECURITY;
CREATE POLICY approval_votes_api ON approval_votes FOR ALL TO relay_api
  USING (true) WITH CHECK (true);
CREATE POLICY approval_votes_api_workspace ON approval_votes AS RESTRICTIVE
  FOR ALL TO relay_api
  USING (workspace_id = current_setting('relay.workspace_id', true))
  WITH CHECK (workspace_id = current_setting('relay.workspace_id', true));
