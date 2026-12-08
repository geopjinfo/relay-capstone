-- Up Migration
-- Workflows kept in Git (REQ-504, D-1499). One row marks a workflow as managed by a file in a
-- repository; the api then refuses definition edits that don't name a commit. The checks match
-- the contract's, so a write that slipped past the api still can't store a bad link.
SET lock_timeout = '5s';

CREATE TABLE workflow_git_sources (
  workspace_id text NOT NULL,
  workflow_id  text NOT NULL,
  -- No userinfo, so a clone url's token is never stored, shown or audited.
  repository   text NOT NULL CHECK (
    char_length(repository) BETWEEN 9 AND 500 AND repository ~ '^https://[^\s?#@]+$'
  ),
  -- Relative to the repository root, forward slashes, no `..` segment.
  path         text NOT NULL CHECK (
    char_length(path) BETWEEN 1 AND 500
    AND path !~ '^/' AND path !~ '(^|/)\.\.(/|$)' AND path !~ '[\\\s]'
  ),
  ref          text NOT NULL CHECK (char_length(ref) BETWEEN 1 AND 255 AND ref !~ '\s'),
  -- SHA-1 or SHA-256 object names, lower case.
  commit_sha   text NOT NULL CHECK (commit_sha ~ '^[0-9a-f]{40}([0-9a-f]{24})?$'),
  updated_by   text NOT NULL,
  updated_at   timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (workspace_id, workflow_id),
  FOREIGN KEY (workflow_id, workspace_id) REFERENCES workflows (id, workspace_id) ON DELETE CASCADE
);

GRANT SELECT, INSERT, UPDATE, DELETE ON workflow_git_sources TO relay_api;

ALTER TABLE workflow_git_sources ENABLE ROW LEVEL SECURITY;
CREATE POLICY workflow_git_sources_api ON workflow_git_sources FOR ALL TO relay_api
  USING (true) WITH CHECK (true);
CREATE POLICY workflow_git_sources_api_workspace ON workflow_git_sources AS RESTRICTIVE
  FOR ALL TO relay_api
  USING (workspace_id = current_setting('relay.workspace_id', true))
  WITH CHECK (workspace_id = current_setting('relay.workspace_id', true));
