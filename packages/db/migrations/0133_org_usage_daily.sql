-- Up Migration
-- Usage metering per org (REQ-751, D-2072). One row per org, UTC day and meter, filled by a
-- rollup from the source rows (runs by creation, steps by start, the AI cost ledger by booking),
-- never inside a worker checkpoint, so the hot path gains no counter row to contend on. A day is
-- re-counted while open and closed an hour after it ends, which covers rows that committed just
-- after midnight. A re-count never lowers a value: retention may delete runs and steps the day
-- already counted, and usage that happened stays used. The ledger has no foreign key to runs, so
-- spend is always re-countable. The api's rollup job runs both functions as owner; they read
-- every workspace, since an org spans workspaces and the api's own policies would hide the others.
SET lock_timeout = '5s';

CREATE TABLE org_usage_daily (
  org_id      text NOT NULL REFERENCES organizations (id),
  day         date NOT NULL,
  meter       text NOT NULL CHECK (meter IN ('runs', 'steps', 'ai_spend_micros')),
  value       bigint NOT NULL CHECK (value >= 0),
  -- Set once the day has ended plus an hour; a closed row is final (billing reports it, REQ-772).
  closed      boolean NOT NULL DEFAULT false,
  counted_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, day, meter)
);

GRANT SELECT ON org_usage_daily TO relay_api;
ALTER TABLE org_usage_daily ENABLE ROW LEVEL SECURITY;
CREATE POLICY org_usage_daily_api ON org_usage_daily FOR SELECT TO relay_api USING (true);
-- Restrictive for every command, so a write grant added later is held to the org too.
CREATE POLICY org_usage_daily_api_org ON org_usage_daily AS RESTRICTIVE FOR ALL TO relay_api
  USING (org_id IN (SELECT org_id FROM workspaces WHERE id = current_setting('relay.workspace_id', true)))
  WITH CHECK (org_id IN (SELECT org_id FROM workspaces WHERE id = current_setting('relay.workspace_id', true)));

-- The steps and spend meters read a day by time across workspaces; runs has runs_created_id_idx
-- (0002). On large tables build them first with CREATE INDEX CONCURRENTLY (RUNBOOK "Indexes on
-- a large table"); IF NOT EXISTS then skips them.
CREATE INDEX IF NOT EXISTS steps_started_idx ON steps (started_at);
CREATE INDEX IF NOT EXISTS ai_cost_ledger_created_idx ON ai_cost_ledger (created_at);

DO $$
BEGIN
  -- Each org's usage on one UTC day, from the source rows. Not granted: the two below call it.
  EXECUTE format($f$
    CREATE FUNCTION relay_usage_count(p_day date)
      RETURNS TABLE (org_id text, meter text, value bigint)
      LANGUAGE sql STABLE SET search_path = pg_catalog, %I, pg_temp
    AS $body$
      WITH b AS (
        SELECT p_day::timestamp AT TIME ZONE 'UTC' AS lo,
               (p_day + 1)::timestamp AT TIME ZONE 'UTC' AS hi
      )
      SELECT w.org_id, 'runs'::text, count(*)::bigint
        FROM runs r JOIN workspaces w ON w.id = r.workspace_id, b
       WHERE r.created_at >= b.lo AND r.created_at < b.hi
       GROUP BY w.org_id
      UNION ALL
      SELECT w.org_id, 'steps', count(*)::bigint
        FROM steps s JOIN workspaces w ON w.id = s.workspace_id, b
       WHERE s.started_at >= b.lo AND s.started_at < b.hi
         -- A recovered run's copied prefix keeps the source's start time; it ran once (0044).
         AND s.carried_from_run_id IS NULL
       GROUP BY w.org_id
      UNION ALL
      -- Unpriced calls count as zero here; the ledger keeps their tokens for a later price.
      SELECT w.org_id, 'ai_spend_micros', coalesce(sum(l.cost_micros), 0)::bigint
        FROM ai_cost_ledger l JOIN workspaces w ON w.id = l.workspace_id, b
       WHERE l.created_at >= b.lo AND l.created_at < b.hi
       GROUP BY w.org_id
    $body$
  $f$, current_schema());

  -- Counts one day into org_usage_daily: open rows take the larger of stored and counted, and the
  -- day's rows close once it ended an hour ago. A day already closed is left whole, new rows
  -- included, since billing may have reported it (REQ-772). Returns rows written.
  EXECUTE format($f$
    CREATE FUNCTION relay_usage_rollup(p_day date)
      RETURNS integer
      LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, %I, pg_temp
    AS $body$
    DECLARE
      final boolean := now() >= (p_day + 1)::timestamp AT TIME ZONE 'UTC' + interval '1 hour';
      written integer;
    BEGIN
      -- Replicas roll the same day in turn, so their upserts never meet in opposite row orders.
      PERFORM pg_advisory_xact_lock(hashtext('relay_usage_rollup'), p_day - date '2000-01-01');
      IF EXISTS (SELECT 1 FROM org_usage_daily WHERE day = p_day AND closed) THEN
        RETURN 0;
      END IF;
      INSERT INTO org_usage_daily AS u (org_id, day, meter, value, closed, counted_at)
      SELECT c.org_id, p_day, c.meter, c.value, final, now() FROM relay_usage_count(p_day) c
      ON CONFLICT (org_id, day, meter) DO UPDATE
        SET value = greatest(u.value, EXCLUDED.value), closed = EXCLUDED.closed, counted_at = now()
        WHERE NOT u.closed;
      GET DIAGNOSTICS written = ROW_COUNT;
      IF final THEN
        UPDATE org_usage_daily SET closed = true WHERE day = p_day AND NOT closed;
      END IF;
      RETURN written;
    END
    $body$
  $f$, current_schema());

  -- The recount check: each org and meter of the day where the stored value and a fresh count
  -- differ. Stored above counted is expected after retention deleted counted rows; counted above
  -- stored means usage the rollup missed.
  EXECUTE format($f$
    CREATE FUNCTION relay_usage_recount(p_day date)
      RETURNS TABLE (org_id text, meter text, stored bigint, recounted bigint)
      LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, %I, pg_temp
    AS $body$
      SELECT coalesce(u.org_id, c.org_id), coalesce(u.meter, c.meter),
             coalesce(u.value, 0), coalesce(c.value, 0)
        FROM (SELECT * FROM org_usage_daily WHERE day = p_day) u
        FULL JOIN relay_usage_count(p_day) c ON c.org_id = u.org_id AND c.meter = u.meter
       WHERE coalesce(u.value, 0) <> coalesce(c.value, 0)
       ORDER BY 1, 2
    $body$
  $f$, current_schema());
END
$$;
REVOKE ALL ON FUNCTION relay_usage_count(date) FROM PUBLIC;
REVOKE ALL ON FUNCTION relay_usage_rollup(date) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION relay_usage_rollup(date) TO relay_api;
REVOKE ALL ON FUNCTION relay_usage_recount(date) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION relay_usage_recount(date) TO relay_api;
