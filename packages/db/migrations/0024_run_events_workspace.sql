-- Up Migration
-- The change feed for a request (REQ-235 part two, D-337): SSE replay reads only the workspace
-- its transaction names in relay.workspace_id, like every tenant read (REQ-219). The functions
-- from 0022 see every workspace and stay the relay's.
SET lock_timeout = '5s';

DO $$
BEGIN
  EXECUTE format($f$
    CREATE FUNCTION relay_run_events_workspace_after(
        p_xact_id xid8, p_event_id bigint, p_limit integer)
      RETURNS SETOF run_events
      LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, %I, pg_temp
    AS $body$
      SELECT e.*
        FROM run_events e
       WHERE e.workspace_id = current_setting('relay.workspace_id', true)
         AND e.xact_id < pg_snapshot_xmin(pg_current_snapshot())
         AND (e.xact_id, e.id) > (p_xact_id, p_event_id)
       ORDER BY e.xact_id, e.id
       LIMIT least(greatest(p_limit, 1), 1000)
    $body$
  $f$, current_schema());

  -- Whether a resume point is still an event of this workspace: one purged by retention, or
  -- never written (a forged or restored id), means the client must refetch state.
  EXECUTE format($f$
    CREATE FUNCTION relay_run_events_workspace_has(p_xact_id xid8, p_event_id bigint)
      RETURNS boolean
      LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, %I, pg_temp
    AS $body$
      SELECT EXISTS (
        SELECT 1 FROM run_events e
         WHERE e.workspace_id = current_setting('relay.workspace_id', true)
           AND e.xact_id = p_xact_id AND e.id = p_event_id)
    $body$
  $f$, current_schema());
END
$$;

REVOKE ALL ON FUNCTION relay_run_events_workspace_after(xid8, bigint, integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION relay_run_events_workspace_after(xid8, bigint, integer) TO relay_api;
REVOKE ALL ON FUNCTION relay_run_events_workspace_has(xid8, bigint) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION relay_run_events_workspace_has(xid8, bigint) TO relay_api;
