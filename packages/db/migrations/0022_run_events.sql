-- Up Migration
-- Change feed outbox (REQ-235, D-335). Every run status change writes a run_events row in the
-- transaction that made it, from a trigger on runs, so no code path (api, worker, purge or a
-- future one) can change a status without its event, and nothing is lost while no relay runs.
-- Readers page on (xact_id, id) below the oldest running transaction, so a row that commits
-- after a later id is never skipped: every row a reader can still find later has a larger
-- xact_id than every row it already took.
SET lock_timeout = '5s';

-- Per-run event number, so a consumer can order one run's events whatever order they reach it.
ALTER TABLE runs ADD COLUMN event_seq integer NOT NULL DEFAULT 0;

CREATE TABLE run_events (
  id              bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  xact_id         xid8 NOT NULL DEFAULT pg_current_xact_id(),
  workspace_id    text NOT NULL,
  run_id          text NOT NULL,
  workflow_id     text NOT NULL,
  seq             integer NOT NULL CHECK (seq >= 1),
  from_status     text,
  to_status       text NOT NULL,
  current_node_id text,
  error_code      text,
  created_at      timestamptz NOT NULL DEFAULT now(),
  UNIQUE (run_id, seq)
);
-- No foreign key to runs: an event outlives its run's purge until retention takes it.
CREATE INDEX run_events_position ON run_events (xact_id, id);
CREATE INDEX run_events_created ON run_events (created_at);
-- A tenant table like every other (REQ-219). No role holds a grant on it: the api reads it only
-- through the functions below, which run as the owner. The restrictive policy is there so a
-- grant added later can't open every workspace by accident.
ALTER TABLE run_events ENABLE ROW LEVEL SECURITY;
CREATE POLICY run_events_api_workspace ON run_events AS RESTRICTIVE FOR ALL TO relay_api
  USING (workspace_id = current_setting('relay.workspace_id', true))
  WITH CHECK (workspace_id = current_setting('relay.workspace_id', true));

-- Stored positions, one per named consumer (the webhook deriver, REQ-237). No workspace data.
CREATE TABLE run_event_cursors (
  name       text PRIMARY KEY CHECK (char_length(name) BETWEEN 1 AND 100),
  xact_id    xid8 NOT NULL,
  event_id   bigint NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now()
);
GRANT SELECT, INSERT, UPDATE ON run_event_cursors TO relay_api;

-- Owned by the migrating owner and SECURITY DEFINER, so neither the api nor the worker role
-- can write run_events directly: only a status change does. The read functions return every
-- workspace's events, for the relay only: a request path (SSE, part two) must read through a
-- function that filters on relay.workspace_id, never these.
DO $$
BEGIN
  EXECUTE format($f$
    CREATE FUNCTION relay_run_event() RETURNS trigger
      LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, %I, pg_temp
    AS $body$
    BEGIN
      IF TG_OP = 'UPDATE' AND NEW.status IS NOT DISTINCT FROM OLD.status THEN
        RETURN NEW;
      END IF;
      NEW.event_seq := CASE WHEN TG_OP = 'INSERT' THEN 1 ELSE OLD.event_seq + 1 END;
      INSERT INTO run_events
        (workspace_id, run_id, workflow_id, seq, from_status, to_status, current_node_id,
         error_code)
      VALUES
        (NEW.workspace_id, NEW.id, NEW.workflow_id, NEW.event_seq,
         CASE WHEN TG_OP = 'UPDATE' THEN OLD.status END, NEW.status, NEW.current_node_id,
         NEW.error ->> 'code');
      RETURN NEW;
    END
    $body$
  $f$, current_schema());

  -- The rows after a position that every reader will agree on: only transactions older than
  -- the oldest one still running, so a slow commit holds the page back instead of being skipped.
  EXECUTE format($f$
    CREATE FUNCTION relay_run_events_after(p_xact_id xid8, p_event_id bigint, p_limit integer)
      RETURNS SETOF run_events
      LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, %I, pg_temp
    AS $body$
      SELECT e.*
        FROM run_events e
       WHERE e.xact_id < pg_snapshot_xmin(pg_current_snapshot())
         AND (e.xact_id, e.id) > (p_xact_id, p_event_id)
       ORDER BY e.xact_id, e.id
       LIMIT least(greatest(p_limit, 1), 1000)
    $body$
  $f$, current_schema());

  -- The newest position a reader could have reached now: where a new consumer starts.
  EXECUTE format($f$
    CREATE FUNCTION relay_run_events_head(OUT xact_id xid8, OUT event_id bigint)
      LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, %I, pg_temp
    AS $body$
      SELECT h.xact_id, h.event_id
        FROM (SELECT e.xact_id, e.id AS event_id
                FROM run_events e
               WHERE e.xact_id < pg_snapshot_xmin(pg_current_snapshot())
               ORDER BY e.xact_id DESC, e.id DESC
               LIMIT 1) h
      UNION ALL
      SELECT '0'::xid8, 0
       WHERE NOT EXISTS (
         SELECT 1 FROM run_events e WHERE e.xact_id < pg_snapshot_xmin(pg_current_snapshot()))
    $body$
  $f$, current_schema());

  -- How far behind a consumer is: the age of the oldest event after its position, committed
  -- or held back by the watermark, so a stalled feed shows as growing lag. Zero when none.
  EXECUTE format($f$
    CREATE FUNCTION relay_run_events_backlog_seconds(p_xact_id xid8, p_event_id bigint)
      RETURNS double precision
      LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, %I, pg_temp
    AS $body$
      SELECT coalesce(
        (SELECT greatest(0, extract(epoch FROM now() - e.created_at))::double precision
           FROM run_events e
          WHERE (e.xact_id, e.id) > (p_xact_id, p_event_id)
          ORDER BY e.xact_id, e.id
          LIMIT 1),
        0)
    $body$
  $f$, current_schema());

  -- Retention: rows older than the window, up to the slowest stored cursor, walked in position
  -- order so a stuck cursor costs one short index scan, not a rescan of the backlog. The window
  -- is at least an hour whatever the caller passes. Bounded per call.
  EXECUTE format($f$
    CREATE FUNCTION relay_run_events_purge(p_older_than_seconds double precision, p_limit integer)
      RETURNS integer
      LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, %I, pg_temp
    AS $body$
      WITH slowest AS (
        SELECT c.xact_id, c.event_id
          FROM run_event_cursors c
         ORDER BY c.xact_id, c.event_id
         LIMIT 1
      ), doomed AS (
        SELECT e.id
          FROM run_events e
         WHERE e.created_at < now() - make_interval(secs => greatest(p_older_than_seconds, 3600))
           AND (NOT EXISTS (SELECT 1 FROM slowest)
                OR (e.xact_id, e.id) <= (SELECT s.xact_id, s.event_id FROM slowest s))
         ORDER BY e.xact_id, e.id
         LIMIT least(greatest(p_limit, 1), 10000)
      ), gone AS (
        DELETE FROM run_events e USING doomed d WHERE e.id = d.id RETURNING 1
      )
      SELECT count(*)::integer FROM gone
    $body$
  $f$, current_schema());
END
$$;

CREATE TRIGGER runs_event BEFORE INSERT OR UPDATE OF status ON runs
  FOR EACH ROW EXECUTE FUNCTION relay_run_event();

REVOKE ALL ON FUNCTION relay_run_event() FROM PUBLIC;
REVOKE ALL ON FUNCTION relay_run_events_after(xid8, bigint, integer) FROM PUBLIC;
REVOKE ALL ON FUNCTION relay_run_events_head() FROM PUBLIC;
REVOKE ALL ON FUNCTION relay_run_events_purge(double precision, integer) FROM PUBLIC;
REVOKE ALL ON FUNCTION relay_run_events_backlog_seconds(xid8, bigint) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION relay_run_events_after(xid8, bigint, integer) TO relay_api;
GRANT EXECUTE ON FUNCTION relay_run_events_head() TO relay_api;
GRANT EXECUTE ON FUNCTION relay_run_events_purge(double precision, integer) TO relay_api;
GRANT EXECUTE ON FUNCTION relay_run_events_backlog_seconds(xid8, bigint) TO relay_api;

