-- Up Migration
-- Indexes for the run list filters (REQ-225, D-305). Expand only: runs_status_idx stays until
-- a contract migration drops it, since an older api build may still plan on it.
SET lock_timeout = '5s';

CREATE INDEX runs_status_created_id_idx ON runs (status, created_at DESC, id DESC);
-- Partial: only failed and cancelled runs carry an error, a small share of the table.
CREATE INDEX runs_error_code_created_id_idx ON runs ((error->>'code'), created_at DESC, id DESC)
  WHERE error IS NOT NULL;
-- The primary key's collation can't serve LIKE 'prefix%'; text_pattern_ops can.
CREATE INDEX runs_id_prefix_idx ON runs (id text_pattern_ops);
