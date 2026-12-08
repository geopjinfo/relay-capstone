-- Up Migration
-- Approval receipts (REQ-383, D-1761, D-1762): one row per decision, written in the decision
-- transaction, chained per run by hash. A new, empty table: nothing existing is locked or copied.
SET lock_timeout = '5s';

CREATE TABLE approval_receipts (
  run_id               text NOT NULL,
  chain_index          integer NOT NULL CHECK (chain_index >= 1),
  approval_id          text NOT NULL UNIQUE REFERENCES approvals (id) ON DELETE CASCADE,
  workspace_id         text NOT NULL REFERENCES workspaces (id),
  step_seq             integer NOT NULL,
  decision             text NOT NULL CHECK (decision IN ('approved', 'rejected')),
  decided_by           text NOT NULL,
  -- No CHECK: a new decision channel shouldn't need a migration to be receipted.
  decided_via          text,
  -- The hash covers the time as a JS Date writes it, so a finer value would never verify.
  decided_at           timestamptz NOT NULL
                       CHECK (decided_at = date_trunc('milliseconds', decided_at)),
  context_sha256       text NOT NULL CHECK (context_sha256 ~ '^[0-9a-f]{64}$'),
  context_verified     boolean NOT NULL,
  prev_receipt_sha256  text CHECK (prev_receipt_sha256 ~ '^[0-9a-f]{64}$'),
  receipt_sha256       text NOT NULL CHECK (receipt_sha256 ~ '^[0-9a-f]{64}$'),
  PRIMARY KEY (run_id, chain_index),
  CONSTRAINT approval_receipts_run_fk FOREIGN KEY (run_id, workspace_id)
    REFERENCES runs (id, workspace_id) ON DELETE CASCADE,
  CONSTRAINT approval_receipts_first_link
    CHECK ((chain_index = 1) = (prev_receipt_sha256 IS NULL))
);

-- A receipt is never changed or removed by the api; purge removes it with its run by cascade.
GRANT SELECT, INSERT ON approval_receipts TO relay_api;

ALTER TABLE approval_receipts ENABLE ROW LEVEL SECURITY;
CREATE POLICY approval_receipts_api ON approval_receipts FOR ALL TO relay_api
  USING (true) WITH CHECK (true);
CREATE POLICY approval_receipts_api_workspace ON approval_receipts AS RESTRICTIVE
  FOR ALL TO relay_api
  USING (workspace_id = current_setting('relay.workspace_id', true))
  WITH CHECK (workspace_id = current_setting('relay.workspace_id', true));

