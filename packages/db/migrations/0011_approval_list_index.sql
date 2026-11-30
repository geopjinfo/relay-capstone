-- Up Migration
-- Serves the paged approvals list in either direction (REQ-225, D-306): pending oldest first on
-- approvals_pending_idx, every other status and the unfiltered list newest first on this one.
SET lock_timeout = '5s';

CREATE INDEX approvals_created_id_idx ON approvals (created_at, id);
