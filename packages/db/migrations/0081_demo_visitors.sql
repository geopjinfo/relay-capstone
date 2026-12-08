-- Up Migration
-- Hosted trial, part one (REQ-486, D-1454). A visitor to the public demo gets a passwordless
-- token; only its SHA-256 is kept, with a hash of the address it came from for the per-address
-- limit. Each run a visitor starts is recorded against them, and they can read and decide only
-- those. Visitors expire; deleting one drops its run links, and the runs stay until retention
-- purges them. Read and written only with RELAY_HOSTED_DEMO on.
SET lock_timeout = '5s';

CREATE TABLE demo_visitors (
  id            text PRIMARY KEY CHECK (id ~ '^dv_[0-9a-f-]{36}$'),
  workspace_id  text NOT NULL REFERENCES workspaces (id),
  token_hash    bytea NOT NULL UNIQUE CHECK (octet_length(token_hash) = 32),
  address_hash  bytea NOT NULL CHECK (octet_length(address_hash) = 32),
  created_at    timestamptz NOT NULL DEFAULT now(),
  expires_at    timestamptz NOT NULL,
  CHECK (expires_at > created_at),
  -- The target of demo_runs' composite key, so a link can't name another workspace's visitor.
  CONSTRAINT demo_visitors_id_workspace_key UNIQUE (id, workspace_id)
);
-- The per-address count on each new visitor, and the sweep of expired ones.
CREATE INDEX demo_visitors_address_idx ON demo_visitors (workspace_id, address_hash, created_at);
CREATE INDEX demo_visitors_expires_idx ON demo_visitors (workspace_id, expires_at);

CREATE TABLE demo_runs (
  run_id        text PRIMARY KEY,
  workspace_id  text NOT NULL REFERENCES workspaces (id),
  visitor_id    text NOT NULL,
  created_at    timestamptz NOT NULL DEFAULT now(),
  -- Composite like every child of runs (0003): a wrong workspace fails the write instead of
  -- linking a run or visitor from another tenant.
  FOREIGN KEY (run_id, workspace_id) REFERENCES runs (id, workspace_id) ON DELETE CASCADE,
  FOREIGN KEY (visitor_id, workspace_id) REFERENCES demo_visitors (id, workspace_id)
    ON DELETE CASCADE
);
-- A visitor's own runs, newest first, and their starts inside the limit's window.
CREATE INDEX demo_runs_visitor_idx ON demo_runs (visitor_id, created_at DESC);
-- The pool cap counts recent demo runs that are queued or running.
CREATE INDEX demo_runs_created_idx ON demo_runs (workspace_id, created_at);

GRANT SELECT, INSERT, DELETE ON demo_visitors TO relay_api;
GRANT SELECT, INSERT ON demo_runs TO relay_api;

-- Held to the api's workspace like every tenant table (REQ-219).
ALTER TABLE demo_visitors ENABLE ROW LEVEL SECURITY;
CREATE POLICY demo_visitors_api ON demo_visitors FOR ALL TO relay_api
  USING (true) WITH CHECK (true);
CREATE POLICY demo_visitors_api_workspace ON demo_visitors AS RESTRICTIVE
  FOR ALL TO relay_api
  USING (workspace_id = current_setting('relay.workspace_id', true))
  WITH CHECK (workspace_id = current_setting('relay.workspace_id', true));

ALTER TABLE demo_runs ENABLE ROW LEVEL SECURITY;
CREATE POLICY demo_runs_api ON demo_runs FOR ALL TO relay_api
  USING (true) WITH CHECK (true);
CREATE POLICY demo_runs_api_workspace ON demo_runs AS RESTRICTIVE
  FOR ALL TO relay_api
  USING (workspace_id = current_setting('relay.workspace_id', true))
  WITH CHECK (workspace_id = current_setting('relay.workspace_id', true));
