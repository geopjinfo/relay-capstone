-- Up Migration
-- Failed-run recovery (REQ-581, D-686). Keep the source reservation until the source is purged.
SET lock_timeout = '5s';

ALTER TABLE runs ADD COLUMN recovery_of text,
  ADD COLUMN recovery_failure_of text,
  ADD COLUMN recovery_continuation jsonb;

ALTER TABLE steps ADD COLUMN carried_from_run_id text,
  ADD COLUMN carried_from_step_seq integer,
  ADD COLUMN carried_send boolean NOT NULL DEFAULT false,
  ADD COLUMN approval_message text,
  ADD COLUMN dispatch_state text,
  ADD CONSTRAINT steps_dispatch_state_check
    CHECK (dispatch_state IN ('pending', 'unknown', 'no_effect')) NOT VALID;
-- Preserve the original positive attempt constraint for readers from before recovery.
ALTER TABLE steps ADD CONSTRAINT steps_carried_check CHECK (
  (carried_from_run_id IS NULL AND carried_from_step_seq IS NULL)
  OR (carried_from_run_id IS NOT NULL AND carried_from_step_seq > 0
    AND carried_from_step_seq IS NOT NULL AND status = 'succeeded'
    AND idempotency_key IS NULL AND next_attempt_at IS NULL AND resume_at IS NULL)
) NOT VALID;
-- Retain the send history on carried rows even after the original run is purged.
ALTER TABLE steps ADD CONSTRAINT steps_carried_send_check CHECK (
  NOT carried_send OR carried_from_run_id IS NOT NULL
) NOT VALID;

CREATE TABLE run_recoveries (
  workspace_id text NOT NULL,
  source_run_id text NOT NULL,
  child_run_id text NOT NULL,
  boundary_seq integer NOT NULL CHECK (boundary_seq > 0),
  PRIMARY KEY (workspace_id, source_run_id),
  CHECK (source_run_id <> child_run_id),
  FOREIGN KEY (source_run_id, workspace_id) REFERENCES runs (id, workspace_id) ON DELETE CASCADE
);

GRANT SELECT, INSERT ON run_recoveries TO relay_api;
ALTER TABLE run_recoveries ENABLE ROW LEVEL SECURITY;
CREATE POLICY run_recoveries_api ON run_recoveries FOR ALL TO relay_api
  USING (true) WITH CHECK (true);
CREATE POLICY run_recoveries_api_workspace ON run_recoveries AS RESTRICTIVE
  FOR ALL TO relay_api USING (workspace_id = current_setting('relay.workspace_id', true))
  WITH CHECK (workspace_id = current_setting('relay.workspace_id', true));

-- pg_temp is last so a caller cannot shadow the trusted relations.
DO $migration$
BEGIN
  EXECUTE format($ddl$
    CREATE FUNCTION relay_copy_recovery_prefix(p_source text, p_child text) RETURNS void
    LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, %I, pg_temp
    AS $copy$
    DECLARE
      ws text := nullif(current_setting('relay.workspace_id', true), '');
      boundary integer;
      copied integer;
      source_cursor text;
    BEGIN
      SELECT link.boundary_seq, src.current_node_id INTO boundary, source_cursor
      FROM run_recoveries link
      JOIN runs src ON src.id = link.source_run_id AND src.workspace_id = ws
      JOIN runs child ON child.id = link.child_run_id AND child.workspace_id = ws
      WHERE link.workspace_id = ws AND link.source_run_id = p_source AND link.child_run_id = p_child
        AND child.workflow_id = src.workflow_id AND child.recovery_of = src.id
        AND src.status = 'failed' AND src.steps_executed = link.boundary_seq
        AND child.status = 'queued' AND child.steps_executed = link.boundary_seq - 1
        AND NOT EXISTS (SELECT FROM jobs WHERE run_id = p_child)
        AND NOT EXISTS (SELECT FROM steps WHERE run_id = p_child);

      IF boundary IS NULL OR NOT EXISTS (
        SELECT FROM steps WHERE run_id = p_source AND workspace_id = ws
          AND step_seq = boundary AND node_id = source_cursor
          AND status = 'failed' AND finished_at IS NOT NULL
          AND (idempotency_key IS NULL OR dispatch_state = 'no_effect')
      ) OR EXISTS (
        SELECT FROM steps WHERE run_id = p_source AND workspace_id = ws
          AND (step_seq > boundary OR (step_seq < boundary AND
            (status <> 'succeeded' OR finished_at IS NULL)))
      ) THEN
        RAISE EXCEPTION 'invalid recovery prefix or destination';
      END IF;

      INSERT INTO steps (workspace_id, run_id, step_seq, node_id, node_type, status, attempt,
        output, started_at, finished_at, duration_ms, carried_from_run_id, carried_from_step_seq,
        approval_message, carried_send)
      SELECT ws, p_child, s.step_seq, s.node_id, s.node_type, s.status, s.attempt,
        s.output, s.started_at, s.finished_at, s.duration_ms,
        coalesce(s.carried_from_run_id, s.run_id), coalesce(s.carried_from_step_seq, s.step_seq),
        coalesce(s.approval_message, a.message), s.carried_send OR s.idempotency_key IS NOT NULL
      FROM steps s
      LEFT JOIN approvals a ON a.workspace_id = ws AND a.run_id = p_source
        AND a.step_seq = s.step_seq AND a.node_id = s.node_id AND a.status = 'approved'
      WHERE s.workspace_id = ws AND s.run_id = p_source AND s.step_seq < boundary;

      GET DIAGNOSTICS copied = ROW_COUNT;
      IF copied <> boundary - 1 THEN
        RAISE EXCEPTION 'recovery prefix is not contiguous';
      END IF;
    END;
    $copy$
  $ddl$, current_schema());
END;
$migration$;

REVOKE ALL ON FUNCTION relay_copy_recovery_prefix(text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION relay_copy_recovery_prefix(text, text) TO relay_api;

-- Ask about cluster-wide worker presence without giving the API access to worker or job rows.
DO $migration$
BEGIN
  EXECUTE format($ddl$
    CREATE FUNCTION relay_recovery_workers_match(
      p_ceiling_feature text, p_required_features text[], p_fresh_seconds double precision
    )
      RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER
      SET search_path = pg_catalog, %I, pg_temp
    AS $match$
      SELECT EXISTS (
        SELECT FROM worker_presence p
        WHERE p.seen_at > now() - make_interval(secs => p_fresh_seconds)
          AND p.features @> p_required_features
      ) AND NOT EXISTS (
        SELECT FROM relay_workers_lacking(p_ceiling_feature, p_fresh_seconds)
      )
    $match$
  $ddl$, current_schema());
END;
$migration$;

REVOKE ALL ON FUNCTION relay_recovery_workers_match(text, text[], double precision) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION relay_recovery_workers_match(text, text[], double precision) TO relay_api;

-- Older workers can still run ordinary jobs during rollout. Their dispatch checkpoints must
-- invalidate earlier evidence too, even when those workers leave the new column untouched.
CREATE FUNCTION relay_step_dispatch_evidence() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog AS $$
DECLARE
  proved boolean;
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.dispatch_state IS NOT NULL THEN
      RAISE EXCEPTION 'invalid dispatch evidence transition';
    END IF;
    IF NEW.status = 'dispatching' THEN
      NEW.dispatch_state := 'pending';
    END IF;
    RETURN NEW;
  END IF;

  -- Only roles that can create dispatch rows may record positive evidence.
  proved := OLD.status = 'dispatching' AND OLD.dispatch_state IS NOT DISTINCT FROM 'pending'
    AND NEW.status IN ('retry_wait', 'succeeded', 'failed', 'cancelled')
    AND NEW.dispatch_state IS NOT DISTINCT FROM 'no_effect'
    AND has_table_privilege(TG_RELID, 'INSERT');
  IF NEW.dispatch_state IS DISTINCT FROM OLD.dispatch_state AND NOT proved AND NOT (
    OLD.status = 'dispatching' AND NEW.status = 'dispatching'
    AND NEW.dispatch_state IS NOT DISTINCT FROM 'unknown'
  ) THEN
    RAISE EXCEPTION 'invalid dispatch evidence transition';
  END IF;

  IF NEW.status = 'dispatching' AND OLD.status <> 'dispatching' THEN
    IF OLD.status = 'retry_wait' AND (OLD.idempotency_key IS NULL OR OLD.dispatch_state = 'no_effect') THEN
      NEW.dispatch_state := 'pending';
    ELSE
      NEW.dispatch_state := 'unknown';
    END IF;
  ELSIF OLD.status = 'dispatching' AND NEW.status <> 'dispatching' AND NOT proved THEN
    NEW.dispatch_state := 'unknown';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER steps_dispatch_evidence
  BEFORE INSERT OR UPDATE OF status, dispatch_state ON steps
  FOR EACH ROW EXECUTE FUNCTION relay_step_dispatch_evidence();
