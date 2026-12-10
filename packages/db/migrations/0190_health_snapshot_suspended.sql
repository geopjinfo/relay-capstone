-- Up Migration
-- REQ-780 (D-2269). A multi-mode claim leaves a suspended org's expired leases as they are until
-- the suspension is lifted (D-2265), so the leases check would warn for the whole suspension.
-- The expired count and the oldest expired age now leave suspended orgs out; every other column
-- is as 0058 wrote it. Only the operator suspends, and only in multi mode, so a single install has
-- no suspension and its counts are the ones before. Same signature, owner, path and grant.
SET lock_timeout = '5s';

DO $$
BEGIN
  -- Volatile, since it reads clock_timestamp(). The job counts read the ready and leased partial
  -- indexes on jobs. A worker is live when it announced itself within p_fresh_seconds; a lease
  -- holder with no fresh row is reported with a null version, as relay_workers_lacking does, so
  -- a worker from before the guard still shows. The suspended ids are the claim's own list
  -- (0184), read once per subquery. jobs.org_id is never null (jobs_org_id_present, validated in
  -- 0144), so `<> ALL` leaves out no lease of an org that isn't suspended.
  EXECUTE format($f$
    CREATE OR REPLACE FUNCTION relay_health_snapshot(p_fresh_seconds double precision)
      RETURNS TABLE (
        leased bigint,
        expired bigint,
        oldest_expired_seconds double precision,
        reclaimed bigint,
        due bigint,
        workers jsonb,
        migrations text[],
        db_now timestamptz
      )
      LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, %I, pg_temp
    AS $body$
      SELECT
        (SELECT count(*) FROM jobs WHERE state = 'leased'),
        (SELECT count(*) FROM jobs WHERE state = 'leased' AND lease_expires_at <= now()
            AND org_id <> ALL ((SELECT relay_suspended_org_ids())::text[])),
        (SELECT extract(epoch FROM now() - min(lease_expires_at))::double precision
           FROM jobs WHERE state = 'leased' AND lease_expires_at <= now()
            AND org_id <> ALL ((SELECT relay_suspended_org_ids())::text[])),
        -- jobs.claims also counts each claim after a park, so a reclaim is the run's own count.
        (SELECT count(*) FROM jobs j JOIN runs r ON r.id = j.run_id
          WHERE j.state IN ('ready', 'leased') AND r.reclaim_count > 0),
        (SELECT count(*) FROM jobs WHERE state = 'ready' AND run_at <= now()),
        (SELECT coalesce(jsonb_agg(w ORDER BY w.owner), '[]'::jsonb) FROM (
           SELECT p.owner, p.worker_version AS version, p.features
             FROM worker_presence p
            WHERE p.seen_at > now() - make_interval(secs => p_fresh_seconds)
           UNION ALL
           SELECT DISTINCT j.lease_owner, NULL::text, NULL::text[]
             FROM jobs j
            WHERE j.state = 'leased'
              AND j.lease_expires_at > now()
              AND j.lease_owner IS NOT NULL
              AND NOT EXISTS (
                SELECT 1 FROM worker_presence p
                 WHERE p.owner = j.lease_owner
                   AND p.seen_at > now() - make_interval(secs => p_fresh_seconds))
         ) w),
        (SELECT coalesce(array_agg(name ORDER BY name), '{}') FROM pgmigrations),
        -- The statement's own time, not the transaction's, for the api to compare with its clock.
        -- Last, so it's read after the counts above (projected left to right), near the end.
        clock_timestamp()
    $body$
  $f$, current_schema());
END
$$;
REVOKE ALL ON FUNCTION relay_health_snapshot(double precision) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION relay_health_snapshot(double precision) TO relay_api;
