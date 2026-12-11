-- Up Migration
-- REQ-719, REQ-574, D-2746 (#1292). 0209 gave relay_demo_mock DELETE on the whole ledger, so its
-- login could drop an unexpired answer and record a different one for the same key. Row-level
-- security now lets it delete only rows past the 24-hour key lifetime and insert only rows stamped
-- now, so a stored answer is never rewritten while its key replays. The owner is not held to it.
SET lock_timeout = '5s';

-- A role of this name made by hand before 0209 was granted the ledger as it stood; stop rather
-- than keep trusting one that can log in, is elevated, or inherits another role's rights.
DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM pg_roles r
     WHERE r.rolname = 'relay_demo_mock'
       AND (r.rolcanlogin OR r.rolsuper OR r.rolcreatedb OR r.rolcreaterole OR r.rolreplication
            OR r.rolbypassrls
            OR EXISTS (SELECT 1 FROM pg_auth_members m WHERE m.member = r.oid))
  ) THEN
    RAISE EXCEPTION 'relay_demo_mock must be NOLOGIN, NOSUPERUSER, NOCREATEDB, NOCREATEROLE, NOREPLICATION, NOBYPASSRLS and a member of no role; fix it and migrate again (RUNBOOK "Database roles")';
  END IF;
END
$$;

-- Not FORCEd: the owner (migrations, tests' fixtures) keeps full access.
ALTER TABLE demo_mock.github_calls ENABLE ROW LEVEL SECURITY;
-- Replay reads any row, and a prune has to see a row to delete it.
CREATE POLICY ledger_replay ON demo_mock.github_calls
  FOR SELECT TO relay_demo_mock USING (true);
-- created_at stays the insert's own time, so a row can't be back-dated into the prune window.
CREATE POLICY ledger_record ON demo_mock.github_calls
  FOR INSERT TO relay_demo_mock WITH CHECK (created_at = now());
-- The controller prunes at 24 hours (apps/chaos main.ts); a younger row's key still replays.
CREATE POLICY ledger_prune ON demo_mock.github_calls
  FOR DELETE TO relay_demo_mock USING (created_at < now() - interval '24 hours');
