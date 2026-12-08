-- Up Migration
-- Review comments on steps (REQ-331, D-1624). A thread is a root comment on one step of a
-- workflow plus its replies, one level deep. Only a root is resolved or reopened. Mentions name
-- workspace members by user id; the api resolves them when the comment is written.
SET lock_timeout = '5s';

CREATE TABLE workflow_comments (
  workspace_id      text NOT NULL REFERENCES workspaces (id),
  workflow_id       text NOT NULL,
  id                text NOT NULL CHECK (id ~ '^cmt_[0-9a-f]{24}$'),
  -- A step id as the definition names it; the step may be renamed or deleted later, and its
  -- threads stay readable under the old id.
  node_id           text NOT NULL CHECK (length(node_id) BETWEEN 1 AND 200),
  -- The root's id on a reply; null on a root.
  thread_id         text,
  body              text NOT NULL CHECK (length(body) BETWEEN 1 AND 4000),
  -- `user:<id>`, `api_key:<id>` or `demo_token`, as audit rows name who acted.
  author            text NOT NULL CHECK (length(author) BETWEEN 1 AND 200),
  author_label      text NOT NULL CHECK (length(author_label) BETWEEN 1 AND 320),
  mention_user_ids  text[] NOT NULL DEFAULT '{}'
    CHECK (cardinality(mention_user_ids) <= 20 AND relay_text_array_unique(mention_user_ids)),
  created_at        timestamptz NOT NULL DEFAULT now(),
  resolved_at       timestamptz,
  resolved_by_label text CHECK (resolved_by_label IS NULL OR length(resolved_by_label) BETWEEN 1 AND 320),
  PRIMARY KEY (workspace_id, workflow_id, id),
  CONSTRAINT workflow_comments_workflow_fkey FOREIGN KEY (workflow_id, workspace_id)
    REFERENCES workflows (id, workspace_id) ON DELETE CASCADE,
  CONSTRAINT workflow_comments_thread_fkey FOREIGN KEY (workspace_id, workflow_id, thread_id)
    REFERENCES workflow_comments (workspace_id, workflow_id, id) ON DELETE CASCADE,
  CONSTRAINT workflow_comments_not_own_thread CHECK (thread_id IS NULL OR thread_id <> id),
  -- Only a root is resolved, and a resolved root names who resolved it.
  CONSTRAINT workflow_comments_resolve_root CHECK (thread_id IS NULL OR resolved_at IS NULL),
  CONSTRAINT workflow_comments_resolved_by CHECK ((resolved_at IS NULL) = (resolved_by_label IS NULL))
);

CREATE INDEX workflow_comments_by_step
  ON workflow_comments (workspace_id, workflow_id, node_id, created_at);
CREATE INDEX workflow_comments_by_thread
  ON workflow_comments (workspace_id, workflow_id, thread_id)
  WHERE thread_id IS NOT NULL;

-- Comments are never edited or deleted through the api; resolving is a column grant.
GRANT SELECT, INSERT ON workflow_comments TO relay_api;
GRANT UPDATE (resolved_at, resolved_by_label) ON workflow_comments TO relay_api;

-- Held to the api's workspace like every tenant table (REQ-219).
ALTER TABLE workflow_comments ENABLE ROW LEVEL SECURITY;
CREATE POLICY workflow_comments_api ON workflow_comments FOR ALL TO relay_api
  USING (true) WITH CHECK (true);
CREATE POLICY workflow_comments_api_workspace ON workflow_comments AS RESTRICTIVE
  FOR ALL TO relay_api
  USING (workspace_id = current_setting('relay.workspace_id', true))
  WITH CHECK (workspace_id = current_setting('relay.workspace_id', true));
