-- Up Migration
-- REQ-574, REQ-719, D-2744 (#1274). The demo mock GitHub's ledger moves from the chaos controller's
-- start-up into a migration, so the controller can connect as a login that owns nothing. The
-- NOLOGIN group role relay_demo_mock gets only what the ledger does (record, replay, prune) and
-- nothing on Relay's own tables; a deployment creates its LOGIN member (RUNBOOK, "Database roles").
SET lock_timeout = '5s';

-- The same shape the controller created at start before this, so a database that already has the
-- ledger keeps its rows and IF NOT EXISTS leaves it alone.
CREATE SCHEMA IF NOT EXISTS demo_mock;
CREATE TABLE IF NOT EXISTS demo_mock.github_calls (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  idempotency_key text UNIQUE,
  method text NOT NULL,
  path text NOT NULL,
  request_hash text NOT NULL,
  status integer NOT NULL,
  body jsonb,
  sample text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

-- Roles are cluster-wide, so a second database on the same cluster (or a re-run) finds it.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'relay_demo_mock') THEN
    BEGIN
      CREATE ROLE relay_demo_mock NOLOGIN;
    EXCEPTION WHEN duplicate_object OR unique_violation THEN
      NULL; -- another database's migration created it first
    END;
  END IF;
END
$$;

-- Record inserts (ON CONFLICT DO NOTHING ... RETURNING id), replay reads, prune deletes. No
-- UPDATE: a stored answer is never rewritten. The identity column needs no sequence grant.
GRANT USAGE ON SCHEMA demo_mock TO relay_demo_mock;
GRANT SELECT, INSERT, DELETE ON demo_mock.github_calls TO relay_demo_mock;
