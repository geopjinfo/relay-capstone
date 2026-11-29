#!/usr/bin/env bash
# Restores a db:backup dump into a fresh compose volume (REQ-205, RUNBOOK "Backup and restore").
# It runs `docker compose down -v` first, which drops the current database, so it refuses to
# start without --yes. Usage: bash scripts/db-restore.sh <file.dump> --yes
set -euo pipefail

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
# A fresh database has nothing to drop, so no --clean.
docker compose exec -T postgres pg_restore -U relay --no-owner --exit-on-error -d relay < "$file"
# migrate finds the migrations applied and the seeds present, and changes nothing.
docker compose up -d --wait
echo "db:restore: restored $file; next: curl -X POST localhost:9210/admin/reset && pnpm verify:smoke"
