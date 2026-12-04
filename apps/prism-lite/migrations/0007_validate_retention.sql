-- Up Migration
-- REQ-596. Validation uses ShareUpdateExclusive after 0003 commits, so it can
-- scan existing reservations without locking out admission, settlement or sweeping.
SET lock_timeout = '5s';

ALTER TABLE prism.reservations VALIDATE CONSTRAINT reservations_status_check;

-- On large tables, prebuild these indexes concurrently outside the runner
-- (RUNBOOK "Indexes on a large table"). Older installs already have them.
-- Skip the DDL for existing indexes to avoid acquiring a Share lock on live tables.
DO $$
BEGIN
  IF to_regclass('prism.reservations_retention') IS NULL THEN
    CREATE INDEX IF NOT EXISTS reservations_retention ON prism.reservations ((coalesce(settled_at, created_at)), id)
      WHERE status IN ('settled', 'released', 'expired');
  END IF;
  IF to_regclass('prism.requests_retention') IS NULL THEN
    CREATE INDEX IF NOT EXISTS requests_retention ON prism.requests (created_at, id);
  END IF;
END
$$;

-- IF NOT EXISTS also skips invalid or unrelated indexes with the same name.
-- Use stable name formatting when comparing the index definitions.
SET LOCAL search_path = pg_catalog;
SET LOCAL quote_all_identifiers = off;
DO $$
DECLARE bad_index text;
BEGIN
  SELECT expected.name INTO bad_index
  FROM (VALUES
    ('reservations_retention',
      'CREATE INDEX reservations_retention ON prism.reservations USING btree (COALESCE(settled_at, created_at), id) '
      'WHERE (status = ANY (ARRAY[''settled''::text, ''released''::text, ''expired''::text]))'),
    ('requests_retention', 'CREATE INDEX requests_retention ON prism.requests USING btree (created_at, id)'),
    ('rate_retention', 'CREATE INDEX rate_retention ON prism.rate USING btree (minute, key_id)')
  ) AS expected(name, definition)
  LEFT JOIN pg_index i ON i.indexrelid = to_regclass('prism.' || expected.name)
  WHERE i.indisvalid IS DISTINCT FROM true
    OR pg_get_indexdef(i.indexrelid) IS DISTINCT FROM expected.definition
  LIMIT 1;

  IF bad_index IS NOT NULL THEN
    RAISE EXCEPTION 'Prism index % is missing, invalid or has an unexpected definition (RUNBOOK "Indexes on a large table")', bad_index;
  END IF;
END
$$;
