-- Up Migration
-- Serves the decisions log (REQ-371, D-1491): decided approvals newest decision first, per
-- workspace. Pending and closed rows never appear there, so the index leaves them out.
-- On a large table, prebuild this exact index with CREATE INDEX CONCURRENTLY outside the
-- transactional migration runner (RUNBOOK "Indexes on a large table"); this then skips it.
SET lock_timeout = '5s';

CREATE INDEX IF NOT EXISTS approvals_decided_idx ON approvals (workspace_id, decided_at, id)
  WHERE status IN ('approved', 'rejected');
