-- Up Migration
-- Review comments (REQ-591 part two, D-1704). A comment belongs to one
-- review and may name a node of the draft; comments are never edited or deleted by the api.
SET lock_timeout = '5s';

ALTER TABLE workflow_reviews
  ADD CONSTRAINT workflow_reviews_id_workspace UNIQUE (id, workspace_id);

CREATE TABLE workflow_review_comments (
  id           text PRIMARY KEY CHECK (id ~ '^rvc_[A-Za-z0-9_-]{1,64}$'),
  workspace_id text NOT NULL,
  review_id    text NOT NULL,
  node_id      text CHECK (char_length(node_id) BETWEEN 1 AND 200),
  author       text NOT NULL CHECK (char_length(author) BETWEEN 1 AND 200),
  body         text NOT NULL CHECK (char_length(body) BETWEEN 1 AND 2000),
  created_at   timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (review_id, workspace_id)
    REFERENCES workflow_reviews (id, workspace_id) ON DELETE CASCADE
);

CREATE INDEX workflow_review_comments_by_review
  ON workflow_review_comments (workspace_id, review_id, created_at, id);

GRANT SELECT, INSERT ON workflow_review_comments TO relay_api;

ALTER TABLE workflow_review_comments ENABLE ROW LEVEL SECURITY;
CREATE POLICY workflow_review_comments_api ON workflow_review_comments FOR ALL TO relay_api
  USING (true) WITH CHECK (true);
CREATE POLICY workflow_review_comments_api_workspace ON workflow_review_comments AS RESTRICTIVE
  FOR ALL TO relay_api
  USING (workspace_id = current_setting('relay.workspace_id', true))
  WITH CHECK (workspace_id = current_setting('relay.workspace_id', true));
