-- Up Migration
-- REQ-644, D-639. Heartbeats change lease_expires_at and updated_at. Leaving both out of
-- jobs indexes makes renewal eligible for a HOT update when its heap page has room.
SET lock_timeout = '5s';
-- The DROP INDEX below needs ACCESS EXCLUSIVE. Taking it first, rather than upgrading from the
-- index build's SHARE lock, keeps a concurrent decide or cancel from deadlocking the migration.
LOCK TABLE jobs IN ACCESS EXCLUSIVE MODE;

-- The reclaim probe uses this partial index to find leased jobs with run_at <= now().
-- It filters their expiry on the heap and sorts expired candidates by oldest expiry.
-- On a large table, prebuild this exact index with CREATE INDEX CONCURRENTLY outside
-- the transactional migration runner (RUNBOOK "Indexes on a large table"). Verify it
-- is valid before applying the migration so IF NOT EXISTS can skip the build.
CREATE INDEX IF NOT EXISTS jobs_leased_run_at_idx ON jobs (run_at) WHERE state = 'leased';
-- A failed concurrent prebuild leaves an invalid index under this name, which IF NOT EXISTS
-- would skip. Refuse to drop the old index until the new one is valid and the expected shape.
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_index i
    WHERE i.indexrelid = to_regclass('jobs_leased_run_at_idx')
      AND i.indrelid = to_regclass('jobs')
      AND i.indisvalid
      AND NOT i.indisunique
      AND pg_get_indexdef(i.indexrelid) LIKE '%ON %jobs USING btree (run_at) WHERE (state = ''leased''%'
  ) THEN
    RAISE EXCEPTION 'jobs_leased_run_at_idx is missing, invalid or not the expected definition; drop it and rebuild it (RUNBOOK "Indexes on a large table")';
  END IF;
END
$$;
DROP INDEX jobs_leased_expiry_idx;

ALTER TABLE jobs SET (fillfactor = 70, autovacuum_vacuum_scale_factor = 0.01);

-- 0005 creates these group roles. Login roles are provisioned per deployment and need
-- their own setting because PostgreSQL applies role defaults at login.
-- D-285 lets an operator precreate these roles for a schema owner without CREATEROLE. There the
-- operator sets the default ahead of the upgrade; a role already at 30s is left alone, and one
-- this owner can't alter gets a warning instead of failing the upgrade.
DO $$
DECLARE r text;
BEGIN
  FOREACH r IN ARRAY ARRAY['relay_api', 'relay_worker', 'relay_purge'] LOOP
    CONTINUE WHEN EXISTS (
      SELECT 1 FROM pg_db_role_setting s JOIN pg_roles g ON g.oid = s.setrole
      WHERE g.rolname = r AND s.setdatabase = 0
        AND 'idle_in_transaction_session_timeout=30s' = ANY (s.setconfig)
    );
    BEGIN
      EXECUTE format('ALTER ROLE %I SET idle_in_transaction_session_timeout = %L', r, '30s');
    EXCEPTION WHEN insufficient_privilege THEN
      RAISE WARNING 'could not set idle_in_transaction_session_timeout on role %; set it as the role owner (RUNBOOK)', r;
    -- Roles are cluster-wide: another database on this cluster applying 0037 at the same moment
    -- can insert the same setting first, which leaves the role as wanted.
    WHEN unique_violation THEN
      NULL;
    END;
  END LOOP;
END
$$;
