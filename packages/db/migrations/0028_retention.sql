-- Up Migration
-- Run retention per workspace (REQ-267, D-328). A workspace's admins set how many days a finished
-- run is kept; null keeps everything, which is v1's rule (D-123) and the default. The api's
-- retention job deletes older finished runs in batches through the relay_purge role, one batch
-- per transaction: the job rows are locked first with SKIP LOCKED (the D-067 order, jobs before
-- runs), the run rows next with the terminal status checked again under that lock, then the runs
-- are deleted and their steps, approvals, job and trigger keys go with them by cascade. The
-- purge role can't take row locks itself (that needs UPDATE), so relay_purge_lock takes them.
SET lock_timeout = '5s';

CREATE TABLE workspace_retention (
  workspace_id        text PRIMARY KEY REFERENCES workspaces (id),
  -- Days after a run finished that it is kept; null keeps every run.
  run_retention_days  integer CHECK (run_retention_days BETWEEN 1 AND 3650),
  updated_at          timestamptz NOT NULL DEFAULT now()
);

GRANT SELECT, INSERT, UPDATE ON workspace_retention TO relay_api;

ALTER TABLE workspace_retention ENABLE ROW LEVEL SECURITY;
CREATE POLICY workspace_retention_api ON workspace_retention FOR ALL TO relay_api
  USING (true) WITH CHECK (true);
CREATE POLICY workspace_retention_api_workspace ON workspace_retention AS RESTRICTIVE FOR ALL
  TO relay_api
  USING (workspace_id = current_setting('relay.workspace_id', true))
  WITH CHECK (workspace_id = current_setting('relay.workspace_id', true));

-- The purge's scan: a workspace's finished runs, oldest first. On a large table build it first
-- with CREATE INDEX CONCURRENTLY (RUNBOOK "Indexes on a large table"); IF NOT EXISTS then skips it.
CREATE INDEX IF NOT EXISTS runs_finished_idx ON runs (workspace_id, finished_at, id)
  WHERE finished_at IS NOT NULL;

-- Both functions are owner-run (SECURITY DEFINER) with the house search_path, so the purge role
-- needs no grant on the outbox or its cursors, and no UPDATE for its row locks (REQ-218).
DO $$
BEGIN
  -- Of the given runs of the workspace, those with a change feed event that a consumer hasn't
  -- passed yet (REQ-235): purging one would leave a webhook or stream to describe a run that is
  -- gone. With no consumer nothing is pending.
  EXECUTE format($f$
    CREATE FUNCTION relay_runs_with_pending_events(p_workspace_id text, p_run_ids text[])
      RETURNS SETOF text
      LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, %I, pg_temp
    AS $body$
      SELECT DISTINCT e.run_id
        FROM run_events e,
             (SELECT xact_id, event_id FROM run_event_cursors
               ORDER BY xact_id, event_id LIMIT 1) c
       WHERE e.workspace_id = p_workspace_id
         AND e.run_id = ANY (p_run_ids)
         AND (e.xact_id, e.id) > (c.xact_id, c.event_id)
    $body$
  $f$, current_schema());

  -- Row locks need UPDATE, which the purge role must not hold (REQ-218). This takes them for it,
  -- in the caller's transaction, in the D-067 order, for the workspace's finished runs only: the
  -- job rows first, then the runs, both SKIP LOCKED so a run a worker, a cancel or a bulk action
  -- holds is left for a later pass, with the terminal status checked again under the run's lock.
  -- Then, in a fresh statement that sees every commit so far, it drops a run that has gained a
  -- live re-run (a re-run holds its original FOR KEY SHARE until it commits, so one still in
  -- flight was already skipped). Returns the runs the caller may now delete. A run with no job
  -- row (none is expected) is locked on its own row.
  EXECUTE format($f$
    CREATE FUNCTION relay_purge_lock(p_workspace_id text, p_run_ids text[])
      RETURNS SETOF text
      LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, %I, pg_temp
    AS $body$
    DECLARE
      jobbed text[];
      locked_jobs text[];
      locked_runs text[];
    BEGIN
      SELECT coalesce(array_agg(j.run_id), '{}') INTO jobbed
        FROM jobs j JOIN runs r ON r.id = j.run_id
       WHERE j.run_id = ANY (p_run_ids) AND r.workspace_id = p_workspace_id;
      SELECT coalesce(array_agg(run_id), '{}') INTO locked_jobs FROM (
        SELECT j.run_id FROM jobs j JOIN runs r ON r.id = j.run_id
         WHERE j.run_id = ANY (jobbed)
           AND r.status IN ('succeeded', 'failed', 'cancelled')
         ORDER BY j.run_id
           FOR UPDATE OF j SKIP LOCKED
      ) l;
      SELECT coalesce(array_agg(id), '{}') INTO locked_runs FROM (
        SELECT r.id FROM runs r
         WHERE r.id = ANY (p_run_ids)
           AND r.workspace_id = p_workspace_id
           AND (r.id = ANY (locked_jobs) OR NOT (r.id = ANY (jobbed)))
           AND r.status IN ('succeeded', 'failed', 'cancelled')
         ORDER BY r.id
           FOR UPDATE SKIP LOCKED
      ) l;
      RETURN QUERY
        SELECT r.id FROM unnest(locked_runs) AS r (id)
         WHERE NOT EXISTS (
           SELECT 1 FROM runs c
            WHERE c.rerun_of = r.id
              AND c.status NOT IN ('succeeded', 'failed', 'cancelled'))
         ORDER BY r.id;
    END
    $body$
  $f$, current_schema());
END
$$;
REVOKE ALL ON FUNCTION relay_runs_with_pending_events(text, text[]) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION relay_runs_with_pending_events(text, text[]) TO relay_purge;
REVOKE ALL ON FUNCTION relay_purge_lock(text, text[]) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION relay_purge_lock(text, text[]) TO relay_purge;
