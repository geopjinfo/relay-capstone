-- Up Migration
-- REQ-596, D-237. Admission writes rate before reservations. Build this index in
-- a separate transaction so its Share lock is never taken under the reservation
-- constraint's AccessExclusive lock. Earlier installs already have the index.
SET lock_timeout = '5s';

-- Skip the table lock if an operator prebuilt this index concurrently.
-- Migration 0007 verifies its definition and validity.
DO $$
BEGIN
  IF to_regclass('prism.rate_retention') IS NULL THEN
    CREATE INDEX IF NOT EXISTS rate_retention ON prism.rate (minute, key_id);
  END IF;
END
$$;
