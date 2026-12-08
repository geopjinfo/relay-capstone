-- Up Migration
-- Draft reviews (REQ-591, D-1703). A review binds to the sha256 of the draft it was asked on, so an
-- edit after approval needs a new review. With publish_requires_review on, publish needs an
-- approved review of the exact draft it publishes, decided by someone other than the requester.
SET lock_timeout = '5s';

CREATE TABLE workflow_reviews (
  id                text PRIMARY KEY CHECK (id ~ '^rev_[A-Za-z0-9_-]{1,64}$'),
  workspace_id      text NOT NULL,
  workflow_id       text NOT NULL,
  definition_sha256 text NOT NULL CHECK (definition_sha256 ~ '^[0-9a-f]{64}$'),
  status            text NOT NULL DEFAULT 'requested'
                    CHECK (status IN ('requested', 'approved', 'changes_requested', 'withdrawn')),
  requested_by      text NOT NULL CHECK (char_length(requested_by) BETWEEN 1 AND 200),
  requested_at      timestamptz NOT NULL DEFAULT now(),
  decided_by        text CHECK (char_length(decided_by) BETWEEN 1 AND 200),
  decided_at        timestamptz,
  note              text CHECK (char_length(note) BETWEEN 1 AND 2000),
  CONSTRAINT workflow_reviews_decided_pair CHECK (
    (status = 'requested') = (decided_at IS NULL) AND (decided_at IS NULL) = (decided_by IS NULL)
  ),
  -- The point of a review is a second person.
  CONSTRAINT workflow_reviews_other_reviewer CHECK (
    status NOT IN ('approved', 'changes_requested') OR decided_by <> requested_by
  ),
  FOREIGN KEY (workflow_id, workspace_id) REFERENCES workflows (id, workspace_id) ON DELETE CASCADE
);

-- One open request per workflow; decided ones stay as history.
CREATE UNIQUE INDEX workflow_reviews_open
  ON workflow_reviews (workspace_id, workflow_id) WHERE status = 'requested';
-- Publish looks up an approval by the draft's hash.
CREATE INDEX workflow_reviews_by_hash
  ON workflow_reviews (workspace_id, workflow_id, definition_sha256) WHERE status = 'approved';

-- Rows are never deleted by the api; deciding or withdrawing sets the decision columns only.
GRANT SELECT, INSERT ON workflow_reviews TO relay_api;
GRANT UPDATE (status, decided_by, decided_at, note) ON workflow_reviews TO relay_api;

ALTER TABLE workflow_reviews ENABLE ROW LEVEL SECURITY;
CREATE POLICY workflow_reviews_api ON workflow_reviews FOR ALL TO relay_api
  USING (true) WITH CHECK (true);
CREATE POLICY workflow_reviews_api_workspace ON workflow_reviews AS RESTRICTIVE
  FOR ALL TO relay_api
  USING (workspace_id = current_setting('relay.workspace_id', true))
  WITH CHECK (workspace_id = current_setting('relay.workspace_id', true));
