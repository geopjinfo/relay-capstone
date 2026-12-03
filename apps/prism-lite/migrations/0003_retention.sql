-- Up Migration
-- REQ-596. AccessExclusive on reservations for the status constraint and Share on requests and rate for their indexes.
-- Function creation and grants write the pg_proc and pg_namespace catalogs under RowExclusive locks.
SET lock_timeout = '5s';

ALTER TABLE prism.reservations
  DROP CONSTRAINT reservations_status_check,
  ADD CONSTRAINT reservations_status_check CHECK (status IN ('held', 'settled', 'released', 'expired'));

CREATE INDEX reservations_retention ON prism.reservations ((coalesce(settled_at, created_at)), id)
  WHERE status IN ('settled', 'released', 'expired');
CREATE INDEX requests_retention ON prism.requests (created_at, id);
CREATE INDEX rate_retention ON prism.rate (minute, key_id);

-- The purge login can lock and delete eligible rows through this function without direct table grants.
CREATE FUNCTION prism.purge_retention_batch(retention_days integer, batch_size integer)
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
      WHERE created_at < now() - make_interval(days => retention_days)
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

REVOKE ALL ON FUNCTION prism.purge_retention_batch(integer, integer) FROM PUBLIC;
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'relay_purge') THEN
    GRANT USAGE ON SCHEMA prism TO relay_purge;
    GRANT EXECUTE ON FUNCTION prism.purge_retention_batch(integer, integer) TO relay_purge;
  ELSE
    RAISE WARNING 'relay_purge role is absent; grant it Prism retention access after Relay is provisioned';
  END IF;
END
$$;
