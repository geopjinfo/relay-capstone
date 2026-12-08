-- Up Migration
-- Deploy on merge (REQ-506, D-1598). A version published by a Git deploy records the commit its
-- file came from and, when the deploy names one, the pull request that merged it. Both are null
-- for a version published any other way. The immutability trigger fires on UPDATE only, so the
-- publish's INSERT sets them and nothing changes them afterwards.
SET lock_timeout = '5s';

-- Nullable with no default: a catalog change, no rewrite. NOT VALID skips a scan under the lock;
-- every existing row is null, and new rows are checked.
ALTER TABLE workflow_versions
  ADD COLUMN git_commit text,
  ADD COLUMN git_pull_request text,
  ADD CONSTRAINT workflow_versions_git_commit_check
    CHECK (git_commit IS NULL OR git_commit ~ '^[0-9a-f]{40}([0-9a-f]{24})?$') NOT VALID,
  -- A pull request link means nothing without the commit it merged. The pattern is
  -- GIT_PULL_REQUEST_PATTERN in @relay/contract: ASCII only, so nothing in it can break out of
  -- the Markdown or HTML that shows it.
  ADD CONSTRAINT workflow_versions_git_pull_request_check
    CHECK (
      git_pull_request IS NULL
      OR (git_commit IS NOT NULL
        AND length(git_pull_request) <= 500
        AND git_pull_request ~ '^https://[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)*(:[0-9]{1,5})?(/[A-Za-z0-9._~%/+-]*)?$')
    ) NOT VALID;
