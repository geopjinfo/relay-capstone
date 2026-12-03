-- Up Migration
-- REQ-644, D-639. Heartbeats change lease_expires_at and updated_at. Leaving both out of
-- jobs indexes makes renewal eligible for a HOT update when its heap page has room.
SET lock_timeout = '5s';

-- The reclaim probe uses this partial index to find leased jobs with run_at <= now().
-- It filters their expiry on the heap and sorts expired candidates by oldest expiry.
-- On a large table, prebuild this exact index with CREATE INDEX CONCURRENTLY outside
-- the transactional migration runner (RUNBOOK "Indexes on a large table"). Verify it
-- is valid before applying the migration so IF NOT EXISTS can skip the build.
CREATE INDEX IF NOT EXISTS jobs_leased_run_at_idx ON jobs (run_at) WHERE state = 'leased';
DROP INDEX jobs_leased_expiry_idx;

ALTER TABLE jobs SET (fillfactor = 70, autovacuum_vacuum_scale_factor = 0.01);

-- 0005 creates these group roles. Login roles are provisioned per deployment and need
-- their own setting because PostgreSQL applies role defaults at login.
ALTER ROLE relay_api SET idle_in_transaction_session_timeout = '30s';
ALTER ROLE relay_worker SET idle_in_transaction_session_timeout = '30s';
ALTER ROLE relay_purge SET idle_in_transaction_session_timeout = '30s';
