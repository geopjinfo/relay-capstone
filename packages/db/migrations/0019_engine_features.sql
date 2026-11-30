-- Up Migration
-- Rolling-deploy guard (REQ-223b, D-313). A run records the engine features it needs, and the
-- claim skips a run whose needs a worker doesn't declare. Workers announce themselves in
-- worker_presence with what they declare, so the api can refuse to turn a feature on while a
-- live worker lacks it. A run that needs nothing ('{}') is claimable by every worker, so every
-- existing run and every graded run keeps the v1 claim.
SET lock_timeout = '5s';

ALTER TABLE runs ADD COLUMN required_features text[] NOT NULL DEFAULT '{}';

-- Runs queued with pinned secrets before this migration (0017) need secret_refs too.
UPDATE runs SET required_features = '{secret_refs}'
 WHERE secret_pins <> '{}'::jsonb
   AND status NOT IN ('succeeded', 'failed', 'cancelled');

CREATE TABLE worker_presence (
  owner          text PRIMARY KEY CHECK (char_length(owner) BETWEEN 1 AND 200),
  worker_version text NOT NULL CHECK (char_length(worker_version) BETWEEN 1 AND 100),
  features       text[] NOT NULL DEFAULT '{}',
  started_at     timestamptz NOT NULL DEFAULT now(),
  seen_at        timestamptz NOT NULL DEFAULT now()
);

-- Holds no workspace data, so no row-level security. Only the worker role writes it; each
-- worker writes its own row by convention, inside the same trust boundary as jobs and runs.
GRANT SELECT, INSERT, UPDATE, DELETE ON worker_presence TO relay_worker;

-- The api's one question: which live workers can't run `p_feature`? A worker is live when it
-- announced itself within `p_fresh_seconds`, or when it holds an unexpired lease. A lease
-- holder with no fresh row is a worker from before this guard (it never announces) or one whose
-- announces are failing, so it is reported with a null version. Owned by the migrating owner because the api's view of jobs is
-- held to one workspace, and a worker anywhere counts; it returns owner names only.
DO $$
BEGIN
  EXECUTE format($f$
    CREATE FUNCTION relay_workers_lacking(p_feature text, p_fresh_seconds double precision)
      RETURNS TABLE (owner text, worker_version text)
      LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, %I, pg_temp
    AS $body$
      SELECT p.owner, p.worker_version
        FROM worker_presence p
       WHERE p.seen_at > now() - make_interval(secs => p_fresh_seconds)
         AND NOT (p_feature = ANY (p.features))
      UNION
      SELECT DISTINCT j.lease_owner, NULL::text
        FROM jobs j
       WHERE j.state = 'leased'
         AND j.lease_expires_at > now()
         AND j.lease_owner IS NOT NULL
         AND NOT EXISTS (
           SELECT 1 FROM worker_presence p
            WHERE p.owner = j.lease_owner
              AND p.seen_at > now() - make_interval(secs => p_fresh_seconds))
    $body$
  $f$, current_schema());
END
$$;
REVOKE ALL ON FUNCTION relay_workers_lacking(text, double precision) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION relay_workers_lacking(text, double precision) TO relay_api;
