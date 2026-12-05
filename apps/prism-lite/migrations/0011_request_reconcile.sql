-- Up Migration
-- REQ-529, D-1170: each logged call says how the cache treated it, why its route was chosen, how
-- many upstream attempts it made, and what the ledger charged beside the true cost.
SET lock_timeout = '5s';

-- No default, so adding the columns rewrites nothing. Rows logged before this migration keep NULL,
-- which reads as "not recorded". The checks are NOT VALID, so no scan runs under this lock; new
-- rows are still checked, and every existing row is NULL, which passes them. The columns arrive
-- in one statement, so one present means all are, and a rerun takes no lock on the log.
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_attribute
    WHERE attrelid = 'prism.requests'::regclass AND attname = 'charge_status' AND NOT attisdropped
  ) THEN
    ALTER TABLE prism.requests
      ADD COLUMN cache text,
      ADD COLUMN route_reason text,
      ADD COLUMN attempts smallint,
      ADD COLUMN charged_micros bigint,
      ADD COLUMN charge_status text,
      ADD CONSTRAINT requests_cache CHECK (cache IN ('hit', 'miss', 'bypass')) NOT VALID,
      ADD CONSTRAINT requests_route_reason CHECK (char_length(route_reason) <= 200) NOT VALID,
      ADD CONSTRAINT requests_attempts CHECK (attempts BETWEEN 0 AND 100) NOT VALID,
      ADD CONSTRAINT requests_charged CHECK (charged_micros >= 0) NOT VALID,
      ADD CONSTRAINT requests_charge_status
        CHECK (charge_status IN ('none', 'settled', 'expired', 'failed')) NOT VALID;
  END IF;
  -- A column added by hand would skip the ALTER above; refuse a half-built log rather than run on it.
  IF (
    SELECT count(*) FROM pg_attribute
    WHERE attrelid = 'prism.requests'::regclass AND NOT attisdropped
      AND attname IN ('cache', 'route_reason', 'attempts', 'charged_micros', 'charge_status')
  ) <> 5 OR (
    SELECT count(*) FROM pg_constraint
    WHERE conrelid = 'prism.requests'::regclass
      AND conname IN ('requests_cache', 'requests_route_reason', 'requests_attempts',
        'requests_charged', 'requests_charge_status')
  ) <> 5 THEN
    RAISE EXCEPTION 'prism.requests has only part of 0011_request_reconcile; drop those columns and rerun';
  END IF;
END
$$;
