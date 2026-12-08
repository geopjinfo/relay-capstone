-- Up Migration
-- REQ-372, D-1683. A failed or cancelled run stays on the attention list until someone
-- acknowledges it, and the acknowledgement is an audit row (area runs, action acknowledged),
-- never a run column. `GET /runs?unacknowledged=true` anti-joins runs against those rows, so this
-- partial index holds only them: one small entry per acknowledged run, keyed the way the join
-- looks them up. On the partitioned table it is created on every monthly partition, and dropping
-- a partition for retention drops its part of the index with it.
-- Postgres can't build a partitioned table's index CONCURRENTLY, so this build holds a SHARE lock
-- on audit_events (and so delays audited writes) while it reads every audit row. On a large
-- trail, prebuild it per partition first (RUNBOOK, "Indexes on a large table"); IF NOT EXISTS then
-- makes this a no-op.
SET lock_timeout = '5s';

CREATE INDEX IF NOT EXISTS audit_events_run_acknowledged ON audit_events (workspace_id, target_id, occurred_at)
  WHERE area = 'runs' AND action = 'acknowledged' AND target_type = 'run' AND outcome = 'success';
