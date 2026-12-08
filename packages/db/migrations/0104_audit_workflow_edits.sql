-- Up Migration
-- Approving a draft review looks for the decider's own edits of the workflow since its last
-- publish or rollback (REQ-591 part two, D-1704), ordered by event id; without this index it
-- would read every event of the workspace. On its own so the build holds no other table's lock.
-- On a large audit trail, prebuild it per partition first (RUNBOOK "Indexes on a large table");
-- this then finds it and finishes at once.
SET lock_timeout = '5s';

CREATE INDEX IF NOT EXISTS audit_events_workflow_edits
  ON audit_events (workspace_id, target_id, id)
  WHERE target_type = 'workflow'
    AND action IN ('created', 'updated', 'published', 'rolled_back');
