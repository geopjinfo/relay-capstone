-- Up Migration
-- Workspace run keys (REQ-416 part two, D-1529). One row per workspace holds the gateway key its
-- runs call routes with, sealed under the workspace data key and bound to the workspace and the
-- row's generation, so an older sealed key copied back into the row doesn't open. A mint takes
-- the row's lease in one statement, calls the gateway with no transaction open, then stores the
-- key fenced on that lease: two mints in one workspace can't store keys out of order.
SET lock_timeout = '5s';

CREATE TABLE ai_run_keys (
  workspace_id     text PRIMARY KEY CHECK (char_length(workspace_id) BETWEEN 1 AND 100),
  -- The gateway's id for the key; it only ever names this workspace's run key.
  key_id           text CHECK (key_id = 'run:' || workspace_id),
  ciphertext       bytea CHECK (octet_length(ciphertext) <= 1024),
  -- Bumped by every stored mint; the sealed key is bound to it.
  generation       integer NOT NULL DEFAULT 0 CHECK (generation >= 0),
  minted_at        timestamptz,
  lease_owner      text CHECK (char_length(lease_owner) <= 200),
  lease_expires_at timestamptz,
  CONSTRAINT ai_run_keys_key_set CHECK (
    (key_id IS NULL) = (ciphertext IS NULL) AND (ciphertext IS NULL) = (minted_at IS NULL)
    AND (ciphertext IS NULL) = (generation = 0)
  ),
  CONSTRAINT ai_run_keys_lease_pair CHECK ((lease_owner IS NULL) = (lease_expires_at IS NULL))
);

-- The api mints; nothing deletes a row or moves it to another workspace. Workers only read the
-- key to call the workspace's routes (part three).
GRANT SELECT, INSERT ON ai_run_keys TO relay_api;
GRANT UPDATE (key_id, ciphertext, generation, minted_at, lease_owner, lease_expires_at)
  ON ai_run_keys TO relay_api;
GRANT SELECT ON ai_run_keys TO relay_worker;
ALTER TABLE ai_run_keys ENABLE ROW LEVEL SECURITY;
CREATE POLICY ai_run_keys_worker ON ai_run_keys FOR SELECT TO relay_worker USING (true);
CREATE POLICY ai_run_keys_api ON ai_run_keys FOR ALL TO relay_api USING (true) WITH CHECK (true);
CREATE POLICY ai_run_keys_api_workspace ON ai_run_keys AS RESTRICTIVE
  FOR ALL TO relay_api
  USING (workspace_id = current_setting('relay.workspace_id', true))
  WITH CHECK (workspace_id = current_setting('relay.workspace_id', true));
