-- Up Migration
-- Separate database roles (REQ-218, D-285). Three NOLOGIN group roles carry the privileges; a
-- deployment creates one LOGIN role per process as a member (RUNBOOK, "Database roles"). The
-- migrate step keeps running as the owner. The graded stack connects as the owner too, so
-- nothing it does changes: an owner bypasses row-level security unless FORCE is set, and it is
-- not.
SET lock_timeout = '5s';

-- Roles are cluster-wide, so a second database on the same cluster (or a re-run) finds them.
DO $$
DECLARE
  r text;
BEGIN
  FOREACH r IN ARRAY ARRAY['relay_api', 'relay_worker', 'relay_purge'] LOOP
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r) THEN
      BEGIN
        EXECUTE format('CREATE ROLE %I NOLOGIN', r);
      EXCEPTION WHEN duplicate_object OR unique_violation THEN
        NULL; -- another database's migration created it first
      END;
    END IF;
  END LOOP;
END
$$;

DO $$
BEGIN
  EXECUTE format('GRANT USAGE ON SCHEMA %I TO relay_api, relay_worker, relay_purge', current_schema());
END
$$;

-- The api: reads everything it serves, writes workflows, queues runs, decides and cancels. It
-- deletes nothing.
GRANT SELECT ON organizations, workspaces, projects, users, org_memberships TO relay_api;
GRANT SELECT, INSERT, UPDATE ON workflows, runs, jobs, api_keys TO relay_api;
GRANT SELECT, UPDATE ON steps, approvals TO relay_api;

-- The worker: claims jobs, advances runs, writes steps, and opens approval gates. It can't
-- decide a gate: no UPDATE on approvals, and the policy below lets it insert only pending ones.
-- It never sees identity or key tables.
GRANT SELECT ON workflows TO relay_worker;
GRANT SELECT, UPDATE ON runs, jobs TO relay_worker;
GRANT SELECT, INSERT, UPDATE ON steps TO relay_worker;
GRANT SELECT, INSERT ON approvals TO relay_worker;

-- Purge (REQ-267): deletes finished runs; steps, approvals and the job go with them by cascade.
GRANT SELECT, DELETE ON runs, steps, approvals, jobs TO relay_purge;

-- Row-level security on approvals holds the worker to pending inserts. Every role that touches
-- the table gets a policy, since enabling RLS denies a role without one.
ALTER TABLE approvals ENABLE ROW LEVEL SECURITY;
CREATE POLICY approvals_api ON approvals FOR ALL TO relay_api USING (true) WITH CHECK (true);
CREATE POLICY approvals_worker_read ON approvals FOR SELECT TO relay_worker USING (true);
CREATE POLICY approvals_worker_open ON approvals FOR INSERT TO relay_worker
  WITH CHECK (status = 'pending' AND decided_by IS NULL AND decided_at IS NULL);
CREATE POLICY approvals_purge ON approvals FOR ALL TO relay_purge USING (true);
