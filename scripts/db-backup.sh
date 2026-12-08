#!/usr/bin/env bash
# pg_dump of the compose database to <dir>/relay-<UTC timestamp>.dump (REQ-205, SAD 7).
# A dump holds unredacted secrets and personal data: the directory is 0700, the file 0600, and
# backups/ is gitignored. Usage: bash scripts/db-backup.sh [dir]   (default: backups)
set -euo pipefail

dir=${1:-backups}
umask 077
mkdir -p "$dir"
chmod 700 "$dir"
file="$dir/relay-$(date -u +%Y%m%dT%H%M%SZ).dump"
tmp="$file.partial"
trap 'rm -f "$tmp"' EXIT

docker compose exec -T postgres pg_dump -U relay -Fc relay > "$tmp"
# An empty or truncated dump must never look like a backup.
if [[ ! -s "$tmp" ]]; then
  echo "db:backup: pg_dump wrote nothing" >&2
  exit 1
fi
docker compose exec -T postgres pg_restore --list < "$tmp" > /dev/null
mv "$tmp" "$file"
chmod 600 "$file"
bytes=$(wc -c < "$file" | tr -d ' ')
echo "db:backup: wrote $file ($bytes bytes)"
# System health shows the newest recorded backup (REQ-433). The dump is good either way, so a
# database without migration 0089 only warns.
if ! docker compose exec -T postgres psql -U relay -d relay -v ON_ERROR_STOP=1 -qc \
  "INSERT INTO backup_records (kind, bytes) VALUES ('dump', $bytes)" > /dev/null; then
  echo "db:backup: warning: couldn't record the backup for System health" >&2
fi
