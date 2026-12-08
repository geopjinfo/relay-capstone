-- Up Migration
-- REQ-433 part two, D-1633. Relay had no record of a backup, so System health could only say
-- "not recorded". `pnpm db:backup` and `pnpm db:pitr base` now add a row here once their file is
-- written and checked. Backups are instance-wide, so the table has no workspace and no RLS; only
-- the owner (the role the scripts run as) writes it, and the api reads the newest row through one
-- owner function, as it reads the rest of System health (D-1262).
SET lock_timeout = '5s';

CREATE TABLE backup_records (
  id          bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  kind        text NOT NULL CHECK (kind IN ('dump', 'pitr_base')),
  finished_at timestamptz NOT NULL DEFAULT now(),
  -- The written file's size; a zero-byte file is never recorded, since the scripts refuse it.
  bytes       bigint NOT NULL CHECK (bytes > 0)
);
-- The health read takes the newest row only.
CREATE INDEX backup_records_finished_at ON backup_records (finished_at DESC);
REVOKE ALL ON backup_records FROM PUBLIC;

DO $$
BEGIN
  EXECUTE format($f$
    CREATE FUNCTION relay_last_backup()
      RETURNS TABLE (kind text, finished_at timestamptz, bytes bigint)
      LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, %I, pg_temp
    AS $body$
      SELECT kind, finished_at, bytes FROM backup_records ORDER BY finished_at DESC, id DESC LIMIT 1
    $body$
  $f$, current_schema());
END
$$;
REVOKE ALL ON FUNCTION relay_last_backup() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION relay_last_backup() TO relay_api;

