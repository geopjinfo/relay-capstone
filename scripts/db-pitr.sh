#!/usr/bin/env bash
# Point-in-time recovery for the compose database (REQ-272, D-405, RUNBOOK "Point-in-time
# recovery"). Physical base backups and archived WAL, each encrypted on the host with AES-256-CBC
# (openssl, PBKDF2) under RELAY_BACKUP_KEY_FILE before it is written to the backup directory, which
# should be off-host storage (a mounted bucket or share). Needs the compose.pitr.yaml overlay for
# WAL archiving; the graded compose file is unchanged.
#
#   bash scripts/db-pitr.sh base <dir>                      base backup, then any new WAL
#   bash scripts/db-pitr.sh wal <dir>                       copy WAL archived since the last call
#   bash scripts/db-pitr.sh restore <dir> [--to <time>] --yes   replace the compose database
#   bash scripts/db-pitr.sh drill <dir> [--to <time>]       restore into a throwaway container
#
# <time> is a timestamp Postgres accepts, with its zone, e.g. '2026-12-01 09:30:00+00'. Without
# --to, recovery replays every WAL segment in <dir>.
set -euo pipefail

PROG=db:pitr
die() {
  echo "$PROG: $*" >&2
  exit "${2:-1}"
}
usage() {
  die "usage: db-pitr.sh base|wal <dir> | restore <dir> [--to <time>] --yes | drill <dir> [--to <time>]" 2
}

cmd=${1:-}
dir=${2:-}
[[ -n "$cmd" && -n "$dir" ]] || usage
shift 2
to=""
yes=0
while (($#)); do
  case "$1" in
    --to)
      [[ $# -ge 2 && -n "$2" ]] || usage
      to=$2
      shift 2
      ;;
    --yes)
      yes=1
      shift
      ;;
    *) die "unknown option $1" 2 ;;
  esac
done
# A timestamp goes into a postgres -c argument: refuse anything that isn't one.
if [[ -n "$to" && ! "$to" =~ ^[0-9]{4}-[0-9]{2}-[0-9]{2}[T\ ][0-9:.]+([+-][0-9:]+|Z|\ UTC)?$ ]]; then
  die "--to must be a timestamp like '2026-12-01 09:30:00+00'" 2
fi

key=${RELAY_BACKUP_KEY_FILE:-}
[[ -n "$key" ]] || die "set RELAY_BACKUP_KEY_FILE to a file holding the backup passphrase"
[[ -s "$key" ]] || die "RELAY_BACKUP_KEY_FILE is missing or empty"
# Anyone who can read the passphrase can read every backup.
mode=$(stat -c %a "$key" 2> /dev/null || stat -f %Lp "$key")
[[ $((8#$mode & 8#077)) -eq 0 ]] ||
  die "RELAY_BACKUP_KEY_FILE must not be readable by group or others (chmod 600)"
command -v openssl > /dev/null || die "openssl is required on this host"

# Compressed first (a forced WAL switch leaves most of a 16 MB segment empty), then encrypted.
enc() { gzip -1 | openssl enc -aes-256-cbc -pbkdf2 -iter 200000 -salt -pass "file:$key"; }
dec() { openssl enc -d -aes-256-cbc -pbkdf2 -iter 200000 -pass "file:$key" | gunzip; }
sha() { (sha256sum 2> /dev/null || shasum -a 256) | cut -d' ' -f1; }

umask 077
stamp() { date -u +%Y%m%dT%H%M%SZ; }

# Copies archived WAL segments not yet in <dir>/wal, oldest first. A partial file never survives.
sync_wal() {
  mkdir -p "$dir/wal"
  chmod 700 "$dir" "$dir/wal"
  local names n=0 seg tmp
  # A stack without compose.pitr.yaml has no archive: a base still restores to its own end
  # (a rollback point before an upgrade), but there is nothing to replay past it.
  if ! docker compose exec -T postgres test -d /wal; then
    [[ "$cmd" == base ]] || die "no /wal in the postgres container; is compose.pitr.yaml in use?"
    echo "$PROG: no WAL archive (compose.pitr.yaml not in use): this base restores to its own end only"
    return 0
  fi
  names=$(docker compose exec -T postgres sh -c 'ls /wal' | tr -d '\r')
  for seg in $names; do
    # A segment, a backup label, or a timeline history file (needed to follow a restore's new
    # timeline: without it, recovery replays the old one past the branch).
    [[ "$seg" =~ ^([0-9A-F]{24}(\.[0-9A-F]{8}\.backup)?|[0-9A-F]{8}\.history)$ ]] || continue
    [[ -e "$dir/wal/$seg.enc" ]] && continue
    tmp="$dir/wal/$seg.enc.partial"
    docker compose exec -T postgres cat "/wal/$seg" | enc > "$tmp"
    mv "$tmp" "$dir/wal/$seg.enc"
    n=$((n + 1))
  done
  echo "$PROG: $n new WAL file(s) in $dir/wal"
}

base_backup() {
  mkdir -p "$dir"
  chmod 700 "$dir"
  local name file tmp sum
  name="base-$(stamp)"
  file="$dir/$name.tar.enc"
  tmp="$file.partial"
  trap 'rm -f "$tmp"' EXIT
  # -X fetch puts the WAL the backup needs inside the tar, so a base alone restores to its end.
  docker compose exec -T postgres pg_basebackup -U relay -D - -Ft -X fetch -c fast | enc > "$tmp"
  # An empty tar encrypts to a block or two: a real base is megabytes.
  (($(wc -c < "$tmp") > 65536)) || die "pg_basebackup wrote nothing usable"
  # The ciphertext's sum, kept encrypted beside it, so a restore can tell a damaged or swapped
  # file before decrypting it.
  sum=$(sha < "$tmp")
  printf '%s\n' "$sum" | enc > "$dir/$name.sha256.enc"
  mv "$tmp" "$file"
  trap - EXIT
  echo "$PROG: wrote $file ($(wc -c < "$file" | tr -d ' ') bytes)"
}

# Decrypts the newest base backup and every WAL file into a 0700 work directory and prints its
# path. The base must be older than --to, or the target would be before the backup's end.
prepare() {
  local work base name want got
  work=$(mktemp -d "${TMPDIR:-/tmp}/relay-pitr.XXXXXX")
  # This runs in a subshell: on any failure, take the decrypted files with it.
  trap 'rm -rf "$work"' EXIT
  base=""
  for f in "$dir"/base-*.tar.enc; do
    [[ -e "$f" ]] || continue
    name=$(basename "$f" .tar.enc)
    if [[ -n "$to" ]]; then
      # base-20261201T093000Z sorts by time; compare as UTC seconds.
      local bt tt
      bt=$(date -u -d "$(sed -E 's/^base-([0-9]{4})([0-9]{2})([0-9]{2})T([0-9]{2})([0-9]{2})([0-9]{2})Z$/\1-\2-\3 \4:\5:\6/' <<< "$name") UTC" +%s)
      tt=$(date -u -d "$to" +%s) || die "can't read --to $to"
      ((bt < tt)) || continue
    fi
    base=$f
  done
  [[ -n "$base" ]] || die "no base backup in $dir${to:+ older than $to}"
  name=$(basename "$base" .tar.enc)
  want=$(dec < "$dir/$name.sha256.enc" 2> /dev/null) ||
    die "can't decrypt $dir/$name.sha256.enc (wrong RELAY_BACKUP_KEY_FILE?)"
  got=$(sha < "$base")
  [[ "$want" == "$got" ]] || die "$base doesn't match its checksum; not restoring it"
  dec < "$base" > "$work/base.tar" || die "can't decrypt $base"
  mkdir "$work/wal"
  for f in "$dir"/wal/*.enc; do
    [[ -e "$f" ]] || continue
    dec < "$f" > "$work/wal/$(basename "$f" .enc)" || die "can't decrypt $f"
  done
  echo "$PROG: using $name and $(find "$work/wal" -type f | wc -l | tr -d ' ') WAL file(s)" >&2
  trap - EXIT
  printf '%s\n' "$work"
}

# The shell a recovery container runs: lay the base down, replay WAL to the target, wait for the
# promotion, then stop cleanly so the next start is an ordinary one. The recovery settings go in
# postgresql.auto.conf for this start only, and the file is put back afterwards.
read -r -d '' RECOVER << 'SH' || true
set -eu
D=/var/lib/postgresql/data
mkdir -p /r && tar xf - -C /r
rm -rf "${D:?}"/* && tar xf /r/base.tar -C "$D"
touch "$D/recovery.signal"
cp "$D/postgresql.auto.conf" /r/auto.conf
{
  echo "restore_command = 'cp /r/wal/%f %p'"
  # On, with no command: the new timeline's history file and segments wait as .ready, and the
  # stack's archive_command ships them on its first start.
  echo "archive_mode = on"
  echo "archive_command = ''"
  echo "listen_addresses = ''"
  if [ -n "$TO" ]; then
    echo "recovery_target_time = '$TO'"
    echo "recovery_target_action = promote"
  fi
} >> "$D/postgresql.auto.conf"
chown -R postgres:postgres "$D" /r && chmod 700 "$D"
su-exec postgres pg_ctl -D "$D" -w -t 3600 -l /r/recovery.log start > /dev/null || {
  grep -E 'FATAL|PANIC' /r/recovery.log | tail -3 >&2
  exit 1
}
i=0
until [ "$(su-exec postgres psql -U relay -d relay -Atc 'SELECT pg_is_in_recovery()')" = f ]; do
  i=$((i + 1))
  # A target past the last WAL, or a broken segment, stops the server: say why, don't wait.
  if ! su-exec postgres pg_ctl -D "$D" status > /dev/null || [ "$i" -ge 3600 ]; then
    tail -20 /r/recovery.log >&2
    exit 1
  fi
  sleep 1
done
su-exec postgres psql -U relay -d relay -Atc "SELECT 'recovered to ' || coalesce(pg_last_xact_replay_timestamp()::text, 'the end of the base backup') || ', runs: ' || (SELECT count(*) FROM runs) || ', migrations: ' || (SELECT count(*) FROM pgmigrations)"
su-exec postgres pg_ctl -D "$D" -w -m fast stop > /dev/null
cp /r/auto.conf "$D/postgresql.auto.conf" && chown postgres:postgres "$D/postgresql.auto.conf"
SH

work=""
vol=""
cleanup() {
  [[ -z "$work" ]] || rm -rf "$work"
  [[ -z "$vol" ]] || docker volume rm -f "$vol" > /dev/null 2>&1 || true
}

restore() {
  [[ $yes -eq 1 ]] || die "this replaces the current database (docker compose down -v); rerun with --yes"
  trap cleanup EXIT
  # Decrypt and check everything before anything is dropped.
  work=$(prepare)
  docker compose down -v
  tar cf - -C "$work" base.tar wal |
    docker compose run --rm --no-deps -T -e "TO=$to" --entrypoint sh postgres -c "$RECOVER"
  docker compose up -d --wait
  echo "$PROG: restored from $dir; next: pnpm verify:smoke"
}

drill() {
  local image start=$SECONDS
  trap cleanup EXIT
  work=$(prepare)
  image=$(docker compose config --images | grep -m1 '^postgres') || die "no postgres image in compose"
  vol="relay-pitr-drill-$(stamp | tr 'A-Z' 'a-z')"
  tar cf - -C "$work" base.tar wal |
    docker run --rm -i -e "TO=$to" -v "$vol:/var/lib/postgresql/data" --entrypoint sh "$image" -c "$RECOVER"
  echo "$PROG: drill passed in $((SECONDS - start)) s; the live database was not touched"
}

case "$cmd" in
  base)
    base_backup
    sync_wal
    ;;
  wal) sync_wal ;;
  restore) restore ;;
  drill) drill ;;
  *) usage ;;
esac
