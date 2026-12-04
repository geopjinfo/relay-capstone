-- Up Migration
-- REQ-597. The purge login can cross workspaces, so only the migration owner may
-- change the routine, its schema or the tables it uses.
SET lock_timeout = '5s';

DO $$
BEGIN
  -- Earlier installs transferred the schema to the gateway. Reclaim it before
  -- replacing the routine so its previous definition is never trusted.
  IF EXISTS (
    SELECT 1 FROM pg_namespace WHERE nspname = 'prism' AND nspowner <> current_user::regrole
  ) THEN
    ALTER SCHEMA prism OWNER TO CURRENT_USER;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'prism_gateway') THEN
    REVOKE CREATE ON SCHEMA prism FROM prism_gateway;
    -- The old owner's implicit USAGE goes away with the ownership transfer.
    GRANT USAGE ON SCHEMA prism TO prism_gateway;
  END IF;
  REVOKE CREATE ON SCHEMA prism FROM PUBLIC;

  -- A former schema owner could have replaced a table. Refuse to run a definer
  -- function against anything other than the migration owner's own tables.
  IF (
    SELECT count(*) FROM pg_class
    WHERE relnamespace = 'prism'::regnamespace AND relowner = current_user::regrole
      AND relkind = 'r' AND relname IN ('reservations', 'requests', 'rate')
  ) <> 3 THEN
    RAISE EXCEPTION 'Prism retention tables must belong to the Prism migration owner';
  END IF;

  -- Ownership alone is insufficient: a table grant (including one via PUBLIC)
  -- can let the gateway install a trigger that runs during the definer's deletes.
  IF EXISTS (
    SELECT 1 FROM pg_class c
    JOIN pg_roles r ON r.rolname = 'prism_gateway'
    WHERE c.relnamespace = 'prism'::regnamespace
      AND c.relname IN ('reservations', 'requests', 'rate')
      AND has_table_privilege(r.oid, c.oid, 'TRIGGER')
  ) THEN
    RAISE EXCEPTION 'prism_gateway must not have TRIGGER on Prism retention tables (RUNBOOK)';
  END IF;
END
$$;

DROP FUNCTION IF EXISTS prism.purge_retention_batch(integer, integer);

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
