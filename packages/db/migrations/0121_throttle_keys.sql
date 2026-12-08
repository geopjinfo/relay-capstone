-- Up Migration
-- Throttle keys (REQ-266, D-1697, D-1698). A job may carry its run's throttle: at most `limit`
-- runs of a (workspace, key) start per `period` window, counted in throttle_buckets by the keyed
-- claim. The claim clears the three columns when it admits the job, so only a job that has never
-- started carries them, and a resume, retry or reclaim of the same run is never throttled again.
-- Nullable with no default, so adding them rewrites nothing.
SET lock_timeout = '5s';

ALTER TABLE jobs ADD COLUMN throttle_key text,
                 ADD COLUMN throttle_limit integer,
                 ADD COLUMN throttle_period_ms integer;
-- NOT VALID: 0122 scans the existing rows under a weaker lock. Every IS NOT NULL is needed: a
-- CHECK passes on NULL. A leased job never carries a throttle, since admission clears it.
ALTER TABLE jobs ADD CONSTRAINT jobs_throttle_check CHECK (
  (throttle_key IS NULL AND throttle_limit IS NULL AND throttle_period_ms IS NULL)
  OR (throttle_key IS NOT NULL AND throttle_limit IS NOT NULL AND throttle_period_ms IS NOT NULL
      AND char_length(throttle_key) <= 200
      AND throttle_limit BETWEEN 1 AND 10000
      AND throttle_period_ms BETWEEN 1000 AND 86400000
      AND state <> 'leased')
) NOT VALID;

-- One row per open window of a (workspace, key, period): how many runs it has admitted. Windows
-- are aligned to a fixed epoch on the database clock, so every worker agrees on them. No
-- workspace FK: a row lives at most a day plus a minute, and a cascade would add a lock edge.
CREATE TABLE throttle_buckets (
  workspace_id  text NOT NULL,
  throttle_key  text NOT NULL CHECK (char_length(throttle_key) <= 200),
  period_ms     integer NOT NULL CHECK (period_ms BETWEEN 1000 AND 86400000),
  window_start  timestamptz NOT NULL,
  window_end    timestamptz NOT NULL,
  starts        integer NOT NULL CHECK (starts >= 1),
  PRIMARY KEY (workspace_id, throttle_key, period_ms, window_start),
  CONSTRAINT throttle_buckets_window_check
    CHECK (window_end = window_start + period_ms * interval '1 millisecond')
);
-- The claim's prefilter reads only open windows; its sweep reads ended ones.
CREATE INDEX throttle_buckets_window_end_idx ON throttle_buckets (window_end);

-- Only the worker's claim counts and sweeps. UPDATE (starts) also lets the sweep lock rows.
GRANT SELECT, INSERT, DELETE ON throttle_buckets TO relay_worker;
GRANT UPDATE (starts) ON throttle_buckets TO relay_worker;
ALTER TABLE throttle_buckets ENABLE ROW LEVEL SECURITY;
CREATE POLICY throttle_buckets_worker ON throttle_buckets FOR ALL TO relay_worker
  USING (true) WITH CHECK (true);
-- Held to the api's workspace like every tenant table (REQ-219), though the api has no grant.
CREATE POLICY throttle_buckets_api_workspace ON throttle_buckets AS RESTRICTIVE
  FOR ALL TO relay_api
  USING (workspace_id = current_setting('relay.workspace_id', true))
  WITH CHECK (workspace_id = current_setting('relay.workspace_id', true));
