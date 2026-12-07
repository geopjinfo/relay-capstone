-- Up Migration
SET LOCAL lock_timeout = '5s';

-- 0014 has committed, so backfill only takes the locks used by ordinary updates.
-- The original 0014 built the index after backfilling. Preserve the history of
-- installs that already ran it, even if a key has since changed workspaces.
DO $$
BEGIN
  IF to_regclass('prism.requests_workspace_created') IS NULL THEN
    UPDATE prism.requests AS request
    SET workspace_id = k.workspace_id
    FROM prism.keys AS k
    WHERE request.key_id = k.id
      AND request.workspace_id IS NULL
      AND k.workspace_id IS NOT NULL;
  END IF;
END
$$;

-- REQ-596. The Relay job supplies the default workspace's retention setting.
-- Replacing the function preserves the owner and the relay_purge grant.
CREATE OR REPLACE FUNCTION prism.purge_retention_batch(retention_days integer, batch_size integer)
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

  -- RowShare and RowExclusive table locks and SKIP LOCKED row locks on each target keep batches independent of live traffic.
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
    WITH doomed AS (
      SELECT id FROM prism.requests
      WHERE coalesce(workspace_id, 'ws_default') = 'ws_default'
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
