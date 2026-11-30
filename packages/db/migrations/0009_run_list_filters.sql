-- Up Migration
-- Indexes for the run list filters (REQ-225, D-305). Expand only: runs_status_idx stays until
-- a contract migration drops it, since an older api build may still plan on it.
-- Plain CREATE INDEX blocks run writes while it builds. On a large table, build these first with
-- CREATE INDEX CONCURRENTLY (RUNBOOK "Indexes on a large table"); IF NOT EXISTS then skips them.
SET lock_timeout = '5s';

CREATE INDEX IF NOT EXISTS runs_status_created_id_idx ON runs (status, created_at DESC, id DESC);
-- Partial: only failed and cancelled runs carry an error, a small share of the table.
CREATE INDEX IF NOT EXISTS runs_error_code_created_id_idx
  ON runs ((error->>'code'), created_at DESC, id DESC) WHERE error IS NOT NULL;
-- The default collation can't serve LIKE 'prefix%'; "C" can. A plain `id = $1` keeps using the
-- primary key, since the planner only picks an index whose collation matches the query's.
CREATE INDEX IF NOT EXISTS runs_id_prefix_idx ON runs (id COLLATE "C");
