-- Up Migration
-- REQ-596, #464. The Relay retention job passes once per workspace, but the two-argument routine
-- only ever deleted the default workspace's request log, so every other workspace's rows stayed
-- forever. This overload takes the workspace whose retention the job is applying. The old routine
-- stays as it was, so an api from before this migration keeps purging the default workspace.
SET LOCAL lock_timeout = '5s';

-- Same body as 0015 with the workspace as a parameter; definer, so relay_purge needs no table grant.
CREATE FUNCTION prism.purge_retention_batch(
  target_workspace text, retention_days integer, batch_size integer
)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog
SET lock_timeout = '5s'
AS $$
DECLARE
  reservations_deleted integer;
  requests_deleted integer := 0;
  rate_deleted integer;
BEGIN
  IF batch_size IS NULL OR batch_size < 1 OR retention_days < 1 THEN
    RAISE EXCEPTION 'Prism retention days and batch size must be positive' USING ERRCODE = '22023';
  END IF;
  -- A missing workspace would otherwise match nothing and look like an empty log.
  IF target_workspace IS NULL OR target_workspace !~ '^[A-Za-z0-9][A-Za-z0-9_-]{0,99}$' THEN
    RAISE EXCEPTION 'Prism retention needs a valid workspace id' USING ERRCODE = '22023';
  END IF;

  -- Reservations and rate rows name no workspace; each pass trims them, and a repeat finds none.
  WITH doomed AS (
    SELECT id FROM prism.reservations
    WHERE status IN ('settled', 'released', 'expired')
      AND coalesce(settled_at, created_at) < now() - interval '24 hours'
    ORDER BY coalesce(settled_at, created_at), id
    LIMIT batch_size FOR UPDATE SKIP LOCKED
  )
  DELETE FROM prism.reservations r USING doomed d WHERE r.id = d.id;
  GET DIAGNOSTICS reservations_deleted = ROW_COUNT;

  IF retention_days IS NOT NULL THEN
    -- Rows from before 0014 have no workspace and belong to the default one; the expression
    -- matches 0016's requests_workspace_created index.
    WITH doomed AS (
      SELECT id FROM prism.requests
      WHERE coalesce(workspace_id, 'ws_default') = target_workspace
        AND created_at < now() - make_interval(days => retention_days)
      ORDER BY created_at, id
      LIMIT batch_size FOR UPDATE SKIP LOCKED
    )
    DELETE FROM prism.requests r USING doomed d WHERE r.id = d.id;
    GET DIAGNOSTICS requests_deleted = ROW_COUNT;
  END IF;

  WITH doomed AS (
    SELECT key_id, minute FROM prism.rate
    WHERE minute < now() - interval '24 hours'
    ORDER BY minute, key_id
    LIMIT batch_size FOR UPDATE SKIP LOCKED
  )
  DELETE FROM prism.rate r USING doomed d WHERE (r.key_id, r.minute) = (d.key_id, d.minute);
  GET DIAGNOSTICS rate_deleted = ROW_COUNT;

  RETURN batch_size IN (reservations_deleted, requests_deleted, rate_deleted);
END
$$;

-- Only the purge login may run it, as with the two-argument routine (0005).
REVOKE ALL ON FUNCTION prism.purge_retention_batch(text, integer, integer) FROM PUBLIC;
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'relay_purge') THEN
    GRANT EXECUTE ON FUNCTION prism.purge_retention_batch(text, integer, integer) TO relay_purge;
  ELSE
    RAISE WARNING 'relay_purge role is absent; grant it Prism retention access after Relay is provisioned';
  END IF;
END
$$;
