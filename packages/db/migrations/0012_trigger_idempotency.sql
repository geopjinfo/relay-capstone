-- Up Migration
-- Opt-in Idempotency-Key on the manual trigger (REQ-229, D-317). One row per key a caller sent,
-- per workflow in a workspace: the run it started and a SHA-256 of the request body, so a retry
-- with the same body gets the same run and a reuse with another body is refused. The run_id
-- reference is deferred to commit because the key is claimed before the run row exists, which is
-- what makes a concurrent duplicate wait on the key instead of starting a second run.
SET lock_timeout = '5s';

CREATE TABLE trigger_idempotency_keys (
  workspace_id     text NOT NULL REFERENCES workspaces (id),
  workflow_id      text NOT NULL,
  idempotency_key  text NOT NULL CHECK (char_length(idempotency_key) BETWEEN 1 AND 255),
  request_sha256   bytea NOT NULL CHECK (length(request_sha256) = 32),
  run_id           text NOT NULL,
  created_at       timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (workspace_id, workflow_id, idempotency_key),
  CONSTRAINT trigger_idempotency_keys_run_fkey FOREIGN KEY (run_id, workspace_id)
    REFERENCES runs (id, workspace_id) ON DELETE CASCADE DEFERRABLE INITIALLY DEFERRED,
  CONSTRAINT trigger_idempotency_keys_workflow_fkey FOREIGN KEY (workflow_id, workspace_id)
    REFERENCES workflows (id, workspace_id)
);
CREATE INDEX trigger_idempotency_keys_run_idx ON trigger_idempotency_keys (run_id);

-- The api claims a key, and re-points one older than the replay window; it never deletes one.
-- Purge removes keys with their run through the cascade. The worker never reads them.
GRANT SELECT, INSERT, UPDATE ON trigger_idempotency_keys TO relay_api;

ALTER TABLE trigger_idempotency_keys ENABLE ROW LEVEL SECURITY;
CREATE POLICY trigger_idempotency_keys_api ON trigger_idempotency_keys FOR ALL TO relay_api
  USING (true) WITH CHECK (true);
CREATE POLICY trigger_idempotency_keys_api_workspace ON trigger_idempotency_keys
  AS RESTRICTIVE FOR ALL TO relay_api
  USING (workspace_id = current_setting('relay.workspace_id', true))
  WITH CHECK (workspace_id = current_setting('relay.workspace_id', true));

