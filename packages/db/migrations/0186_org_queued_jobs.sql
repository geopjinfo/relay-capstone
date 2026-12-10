-- Up Migration
-- REQ-743, D-2023. Per-org admission counts the org's runs waiting for a worker across every
-- workspace of the org, while the api role sees only the workspace its transaction names. This
-- owner's function returns one number for the org of relay.workspace_id and nothing else, so no
-- row of another workspace leaves it. It counts due ready jobs as queue admission does (REQ-261),
-- through jobs_ready_org_run_at_idx, and stops at p_cap, so a deep backlog costs at most p_cap
-- index entries. priority_ms is never negative (0029), so the run_at bound only narrows the scan.
SET lock_timeout = '5s';

DO $$
BEGIN
  EXECUTE format($f$
    CREATE FUNCTION relay_org_queued_jobs(p_cap integer) RETURNS integer
      LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, %I, pg_temp
    AS $body$
    DECLARE
      v_org text;
    BEGIN
      IF p_cap IS NULL OR p_cap < 0 THEN
        RAISE EXCEPTION 'relay_org_queued_jobs needs a cap of 0 or more' USING ERRCODE = '22023';
      END IF;
      SELECT org_id INTO v_org FROM workspaces
       WHERE id = current_setting('relay.workspace_id', true);
      IF v_org IS NULL THEN
        RAISE EXCEPTION 'relay_org_queued_jobs needs relay.workspace_id' USING ERRCODE = '42501';
      END IF;
      RETURN (SELECT count(*) FROM (
                SELECT 1 FROM jobs j
                 WHERE j.org_id = v_org AND j.state = 'ready' AND j.run_at <= now()
                   AND j.run_at + j.priority_ms * interval '1 millisecond' <= now()
                 LIMIT p_cap) due);
    END
    $body$
  $f$, current_schema());
END
$$;
REVOKE ALL ON FUNCTION relay_org_queued_jobs(integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION relay_org_queued_jobs(integer) TO relay_api;
