-- Up Migration
-- Builder presence and the soft edit lock (REQ-330, D-1622). Each open builder tab says every few
-- seconds who it is and whether it edits; a row older than 30 seconds is gone in every read. The
-- lock is one row per workflow that the editing tab extends; anyone may take it over, and nothing
-- that saves or runs reads either table, so the lock warns but never blocks.
SET lock_timeout = '5s';

CREATE TABLE builder_presence (
  workspace_id text NOT NULL REFERENCES workspaces (id),
  workflow_id  text NOT NULL,
  -- `user:<id>`, `api_key:<id>` or `demo_token`, as audit rows name who acted.
  principal    text NOT NULL CHECK (length(principal) BETWEEN 1 AND 200),
  label        text NOT NULL CHECK (length(label) BETWEEN 1 AND 320),
  editing      boolean NOT NULL DEFAULT false,
  seen_at      timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (workspace_id, workflow_id, principal),
  CONSTRAINT builder_presence_workflow_fkey FOREIGN KEY (workflow_id, workspace_id)
    REFERENCES workflows (id, workspace_id) ON DELETE CASCADE
);

CREATE TABLE builder_locks (
  workspace_id text NOT NULL REFERENCES workspaces (id),
  workflow_id  text NOT NULL,
  holder       text NOT NULL CHECK (length(holder) BETWEEN 1 AND 200),
  holder_label text NOT NULL CHECK (length(holder_label) BETWEEN 1 AND 320),
  expires_at   timestamptz NOT NULL,
  -- Who held it when it was last taken over, so their tab can say who took it.
  taken_from   text CHECK (taken_from IS NULL OR length(taken_from) BETWEEN 1 AND 200),
  updated_at   timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (workspace_id, workflow_id),
  CONSTRAINT builder_locks_workflow_fkey FOREIGN KEY (workflow_id, workspace_id)
    REFERENCES workflows (id, workspace_id) ON DELETE CASCADE
);

GRANT SELECT, INSERT, UPDATE, DELETE ON builder_presence TO relay_api;
GRANT SELECT, INSERT, UPDATE, DELETE ON builder_locks TO relay_api;

-- Held to the api's workspace like every tenant table (REQ-219).
ALTER TABLE builder_presence ENABLE ROW LEVEL SECURITY;
CREATE POLICY builder_presence_api ON builder_presence FOR ALL TO relay_api
  USING (true) WITH CHECK (true);
CREATE POLICY builder_presence_api_workspace ON builder_presence AS RESTRICTIVE
  FOR ALL TO relay_api
  USING (workspace_id = current_setting('relay.workspace_id', true))
  WITH CHECK (workspace_id = current_setting('relay.workspace_id', true));

ALTER TABLE builder_locks ENABLE ROW LEVEL SECURITY;
CREATE POLICY builder_locks_api ON builder_locks FOR ALL TO relay_api
  USING (true) WITH CHECK (true);
CREATE POLICY builder_locks_api_workspace ON builder_locks AS RESTRICTIVE
  FOR ALL TO relay_api
  USING (workspace_id = current_setting('relay.workspace_id', true))
  WITH CHECK (workspace_id = current_setting('relay.workspace_id', true));
