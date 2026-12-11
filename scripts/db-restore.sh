#!/usr/bin/env bash
# Restores a db:backup dump into a fresh compose volume (REQ-205, RUNBOOK "Backup and restore").
# It runs `docker compose down -v` first, which drops the current database, so it refuses to
# start without --yes. Usage: bash scripts/db-restore.sh <file.dump> --yes
set -euo pipefail

script_dir=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
# shellcheck source=scripts/db-role-defaults.sh
source "$script_dir/db-role-defaults.sh"

file=""
yes=0
for arg in "$@"; do
  case "$arg" in
    --yes) yes=1 ;;
    -*) echo "db:restore: unknown option $arg" >&2; exit 2 ;;
    *) file=$arg ;;
  esac
done
if [[ -z "$file" ]]; then
  echo "usage: bash scripts/db-restore.sh <file.dump> --yes" >&2
  exit 2
fi
if [[ ! -s "$file" ]]; then
  echo "db:restore: $file is missing or empty" >&2
  exit 1
fi
if (( ! yes )); then
  echo "db:restore: this drops the current database (docker compose down -v); rerun with --yes" >&2
  exit 2
fi

docker compose down -v
# Postgres alone: the migrate service would create the tables first and the restore would conflict.
docker compose up -d --wait postgres
# Roles are cluster-wide, so a dump doesn't carry them, but its grants and policies name them
# (REQ-218, REQ-597): create the Relay groups and Prism gateway before restoring their ACLs.
docker compose exec -T postgres psql -U relay -d relay -v ON_ERROR_STOP=1 -q <<'SQL'
DO $$
DECLARE
  r text;
BEGIN
  FOREACH r IN ARRAY ARRAY['relay_api', 'relay_worker', 'relay_purge'] LOOP
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r) THEN
      BEGIN
        EXECUTE format('CREATE ROLE %I NOLOGIN', r);
      EXCEPTION WHEN duplicate_object OR unique_violation THEN
        NULL; -- another database's migration created it first
      END;
    END IF;
  END LOOP;
END
$$;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'prism_gateway') THEN
    CREATE ROLE prism_gateway NOLOGIN CONNECTION LIMIT 10;
  END IF;
END
$$;
SQL
# A fresh database has nothing to drop, so no --clean.
docker compose exec -T postgres pg_restore -U relay --no-owner --exit-on-error -d relay < "$file"
# Logical dumps do not carry pg_db_role_setting; 0037's group defaults must follow the restore.
docker compose exec -T postgres psql -U relay -d relay -v ON_ERROR_STOP=1 -q <<SQL
$(relay_db_role_defaults_sql)
$(relay_db_role_defaults_check_sql)
SQL
# migrate finds the migrations applied and the seeds present, and changes nothing.
docker compose up -d --wait
echo "db:restore: restored $file; next: curl -X POST localhost:9210/admin/reset && pnpm verify:smoke"
