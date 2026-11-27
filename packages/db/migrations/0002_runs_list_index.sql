-- Up Migration
-- Serves the unfiltered run list newest first (REQ-077, D-171). Expand only.
SET lock_timeout = '5s';

CREATE INDEX runs_created_id_idx ON runs (created_at DESC, id DESC);
